"use strict";

const { TEXT_PROFILE } = require("./acp-adapter");
const { runAgyText, FINGERPRINT } = require("./acp-client");
const { makeReviewPrompt, parseReviewResponse, assessToolFreeObservability, MAX_PACKAGE_BYTES } = require("../../../workflow/tool-free-review");

const reviewScope = Object.freeze({ ...TEXT_PROFILE.scope, profile: "acp_bounded_review_gemini4_hydrogen_high_v1",
  baseSessionProfile: TEXT_PROFILE.scope.profile, input: "host-provided-review-package", maxReviewPackageBytes: MAX_PACKAGE_BYTES,
  outputFormatRevision: 2 });
const requirements = new Set(["transport", "structured_response", "process_cleanup", "review", "tool_free_review"]);
const denied = code => ({ status: "ERROR", response: "", artifacts: [], error: { code, message: code } });
function makeCandidateReviewPrompt(reviewPackage) {
  const format = 'When a finding cannot be located in a supplied source file, use "<package>" as its location.';
  return format + "\n" + makeReviewPrompt(reviewPackage);
}

// Only the qualification harness constructs this adapter. No ordinary owner or
// text request can use it. The ACP client owns the global serial process lease.
function createBoundedReviewCandidate({ workRoot, healthCheck, runner = runAgyText }) {
  const active = new Map();
  return {
    transport: "acp", healthCheck,
    cancel(taskId) {
      const controller = active.get(taskId);
      if (!controller || controller.signal.aborted) return false;
      controller.abort();
      return true;
    },
    async runTask(task, context = {}) {
      const meta = task.metadata;
      if (!task.taskId || task.executionProfile !== "reviewer_safe" || meta?.role !== "reviewer"
          || typeof meta.reviewedOwnerAgentId !== "string" || !meta.reviewedOwnerAgentId.trim() || meta.reviewedOwnerAgentId === "antigravity"
          || meta.workerContract || meta.testContract || meta.nestedOmaRun
          || !Array.isArray(context.requirements) || !["transport","structured_response","process_cleanup"].every(cap => context.requirements.includes(cap))
          || context.requirements.some(cap => !requirements.has(cap))) return denied("ACP_BOUNDED_REVIEW_SCOPE_REQUIRED");
      if (active.size) return denied("AGY_REVIEW_BUSY");
      if (!Number.isInteger(task.timeoutMs) || task.timeoutMs < 1000 || task.timeoutMs > reviewScope.timeoutMs) return denied("ACP_DEADLINE_INVALID");
      let prompt;
      try { prompt = makeCandidateReviewPrompt(meta.reviewPackage); } catch { return denied("REVIEW_PACKAGE_INVALID"); }
      const health = healthCheck();
      if (health.status !== "SUCCESS") return health;
      const controller = new AbortController();
      const abort = () => controller.abort();
      active.set(task.taskId, controller);
      context.abortSignal?.addEventListener("abort", abort, { once: true });
      if (context.abortSignal?.aborted) abort();
      try {
        const result = await runner({ executable: health.runtime.executable, expectedFingerprint: FINGERPRINT, workRoot, prompt,
          timeoutMs: task.timeoutMs, signal: controller.signal, boundedPrompt: true, includeDefaultCustomizations: false,
          sessionConfig: TEXT_PROFILE.sessionConfig, requiredSessionConfig: TEXT_PROFILE.requiredConfig, auditResponse: true,
          validateResponse: response => parseReviewResponse(response).valid });
        if (result.status !== "SUCCESS") return result;
        const parsed = parseReviewResponse(result.response), observed = assessToolFreeObservability(result.metadata?.observability);
        if (!parsed.valid || !observed.passed || !result.metadata?.lifecycle?.trustedTerminalResult || !result.metadata?.settled || healthCheck().status !== "SUCCESS") {
          return { ...result, ...denied("ACP_BOUNDED_REVIEW_EVIDENCE_INVALID") };
        }
        return { ...result, metadata: { ...result.metadata, scope: reviewScope, reviewParsed: parsed, toolFree: observed, attemptsCount: 1, transport: "acp" } };
      } finally {
        active.delete(task.taskId);
        context.abortSignal?.removeEventListener("abort", abort);
      }
    },
  };
}
module.exports = { createBoundedReviewCandidate, makeCandidateReviewPrompt, reviewScope };
