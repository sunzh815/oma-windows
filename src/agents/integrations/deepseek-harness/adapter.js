"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { DeepSeekHarnessBridgeClient } = require("./bridge-client.js");
const { deepSeekHarnessManifest } = require("./manifest.js");
const { isPathInside, normalizeWorkerContract } = require("../../../execution/workspace-contract.js");
const { assessToolFreeObservability, makeReviewPrompt, parseReviewResponse, validateReviewPackage } = require("../../../workflow/tool-free-review.js");
const { captureReviewChanges } = require("../../../workflow/host-text-review.js");
const { HOST_BRIDGE_DISPATCH } = require("../../capability/bridge-dispatch.js");
const { snapshotWorkspace: captureWorkspace, changedWorkspaceFiles } = require("../../../execution/workspace-snapshot.js");

function safeSegment(value) { return String(value || "task").replace(/[^A-Za-z0-9_-]/g, "_"); }
function exactReply(goal) {
  const match = /(?:return|reply)\s+exactly\s*:\s*([^\r\n]+)/i.exec(String(goal || ""));
  return match ? match[1].trim() : null;
}
function projectIdFor(cwd) { return `oma-deepseek-${crypto.createHash("sha256").update(cwd).digest("hex").slice(0, 16)}`; }
function workspacePath(cwd, relativePath) {
  const root = path.resolve(cwd);
  const target = path.resolve(root, relativePath);
  if (target !== root && !target.startsWith(`${root}${path.sep}`)) throw new Error("Bridge result path escapes workspace");
  return target;
}

function codedError(code, message) { const error = new Error(message); error.code = code; return error; }
function fileHash(content) { return crypto.createHash("sha256").update(content).digest("hex"); }
function isExactTerminal(receipt, taskId, sessionId) {
  return Boolean(sessionId && receipt?.task_id === taskId && receipt.session_id === sessionId
    && ["completed", "failed", "cancelled"].includes(receipt.status));
}

function snapshotWorkspace(root, options) {
  return captureWorkspace(root, { ...options, errorPrefix: "DEEPSEEK" });
}

function rollbackWorkspace(before) {
  const root = before.root;
  for (const entry of fs.readdirSync(root)) {
    const target = workspacePath(root, entry);
    if (target === root || !isPathInside(root, target)) throw codedError("DEEPSEEK_WORKSPACE_ROLLBACK_FAILED", "Rollback target escaped the controlled workspace");
    fs.rmSync(target, { recursive: true, force: true });
  }
  for (const relative of [...before.directories].sort((a, b) => a.length - b.length)) fs.mkdirSync(relative ? workspacePath(root, relative) : root, { recursive: true });
  for (const [relative, entry] of before.files) {
    if (entry.type !== "file") throw codedError("DEEPSEEK_WORKSPACE_ROLLBACK_FAILED", `Cannot restore pre-existing symlink: ${relative}`);
    const target = workspacePath(root, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, entry.content);
    fs.chmodSync(target, entry.mode);
  }
  const restored = snapshotWorkspace(root, { maxFiles: Math.max(before.files.size + 100, 2_000), maxBytes: Math.max(before.bytes + 1024 * 1024, 32 * 1024 * 1024) });
  if (changedWorkspaceFiles(before, restored).length) throw codedError("DEEPSEEK_WORKSPACE_ROLLBACK_FAILED", "Writable workspace could not be restored to its pre-task state");
}

class DeepSeekHarnessWorkerAdapter {
  constructor({ bridgeClient = new DeepSeekHarnessBridgeClient(), manifest = deepSeekHarnessManifest, projectIdFactory = projectIdFor, now = () => Date.now(), writableRoots = [], maxSnapshotFiles = 2_000, maxSnapshotBytes = 32 * 1024 * 1024 } = {}) {
    this.bridgeClient = bridgeClient;
    this.manifest = manifest;
    this.projectIdFactory = projectIdFactory;
    this.now = now;
    this.writableRoots = writableRoots.map((entry) => path.resolve(entry));
    this.maxSnapshotFiles = maxSnapshotFiles;
    this.maxSnapshotBytes = maxSnapshotBytes;
    this.active = new Map();
  }

  async healthCheck() {
    try {
      const health = await this.bridgeClient.health();
      const agent = health?.acp?.agent || {};
      const runtime = health?.acp?.runtime || null;
      const controlledVersion = typeof runtime?.version === "string" && runtime.version ? runtime.version : null;
      const agentVersion = typeof agent.version === "string" && agent.version ? agent.version : null;
      const runtimeVersion = controlledVersion || agentVersion;
      const runtimeFingerprint = runtime?.actualFingerprint || runtime?.fingerprint || null;
      const bindingValid = !runtime || (runtime.bindingStatus === "VALID"
        && Boolean(controlledVersion && runtimeFingerprint && runtime.expectedFingerprint)
        && runtimeFingerprint === runtime.expectedFingerprint);
      const dispatchAvailable = health?.status === "ok" && health?.acp?.running === true;
      return {
        ok: dispatchAvailable && bindingValid,
        ...(dispatchAvailable && !bindingValid ? { dispatchAvailable: true } : {}),
        agentId: this.manifest.agentId,
        transport: this.manifest.runtime.type,
        runtimeVersion,
        bridgeVersion: null,
        versionUnavailable: !runtimeVersion,
        ...(runtime ? { runtimeFingerprint, bindingStatus: bindingValid ? "VALID" : "INVALID" } : {}),
        ...(runtime ? { runtime: { agentId: this.manifest.agentId, version: controlledVersion, fingerprint: runtimeFingerprint, platform: runtime.platform || null, commandTool: runtime.commandTool || null, bindingStatus: bindingValid ? "VALID" : "INVALID" } } : {}),
        details: { protocolVersion: health?.acp?.protocol_version ?? null, agentName: agent.name || null, ...(runtime ? { agentVersion } : {}) },
      };
    } catch (cause) {
      return { ok: false, agentId: this.manifest.agentId, transport: this.manifest.runtime.type, runtimeVersion: null, bridgeVersion: null, versionUnavailable: true, details: { code: cause?.code || "BRIDGE_UNREACHABLE", message: cause?.message || String(cause) } };
    }
  }

  async getRuntimeVersion() { return (await this.healthCheck()).runtimeVersion; }

  async runTask(payload = {}, context = {}) {
    const startedAt = this.now();
    const taskId = payload.taskId;
    const cwd = path.resolve(payload.cwd || context.cwd || "");
    if (!taskId || !payload.prompt || !fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
      return this.#result(context, taskId, "ERROR", "", [], null, startedAt, { code: "INVALID_TASK", message: "taskId, prompt, and an existing cwd are required" });
    }
    const requirements = Array.isArray(context.requirements) ? context.requirements : [];
    if (requirements.includes("tool_free_review")) return this.#runToolFreeReview(payload, context, cwd, startedAt);
    if (requirements.includes("review")) {
      try {
        payload = { ...payload, prompt: makeReviewPrompt(validateReviewPackage(payload.metadata?.reviewPackage), { toolFree: false }) };
      } catch (cause) {
        return this.#result(context, taskId, "ERROR", "", [], null, startedAt, { code: "REVIEW_PACKAGE_INVALID", message: cause?.message || String(cause) });
      }
    }
    const resultPath = path.posix.join(".oma-harness-results", `${safeSegment(taskId)}.txt`);
    const exact = exactReply(payload.prompt);
    let writePolicy = null;
    let beforeSnapshot = null;
    let changeEvidence = null;
    let rolledBack = false;
    let submitted = false;
    let bridgeResult;
    let receiptSource = "task_response";
    const abort = new AbortController();
    const state = { taskId, sessionId: null, cancelled: false, timedOut: false, cancelPromise: null, abort };
    this.active.set(taskId, state);
    const timeoutMs = Number.isFinite(payload.timeoutMs) && payload.timeoutMs > 0 ? payload.timeoutMs : 30_000;
    let timer = null;
    try {
      writePolicy = this.#writePolicy(payload, context, cwd, resultPath);
      if (writePolicy) beforeSnapshot = snapshotWorkspace(cwd, { maxFiles: this.maxSnapshotFiles, maxBytes: this.maxSnapshotBytes });
      timer = setTimeout(() => {
        if (!state.cancelled) state.timedOut = true;
        state.cancelPromise ??= this.#requestCancel(state);
        abort.abort();
      }, timeoutMs);
      const session = await this.bridgeClient.createSession({ project_id: this.projectIdFactory(cwd), workspace: cwd, continue_session: true }, { signal: abort.signal });
      state.sessionId = session.session_id;
      if (state.cancelled || state.timedOut) { state.cancelPromise = this.#requestCancel(state); throw new Error("Session arrived after task stopped"); }
      const instruction = writePolicy ? [
        "Work only inside the supplied workspace. Do not use or modify paths outside it.",
        `You may modify only these exact workspace-relative files: ${writePolicy.contract.allowedChanges.join(", ")}.`,
        "Do not access credentials, secrets, Capability Registry files, Coordinator permissions, or nested OMA runs.",
        `Write the final response as plain UTF-8 text, with no surrounding commentary, to ${resultPath}.`,
        "The Host will compare the complete workspace before and after execution and will roll back every change if any undeclared path changes.",
        `Task goal: ${payload.prompt}`,
      ].join("\n") : [
        "Work only inside the supplied workspace. Do not use or modify paths outside it.",
        `Write the final response as plain UTF-8 text, with no surrounding commentary, to ${resultPath}.`,
        "Do not modify any other file for this bounded worker transport task.",
        `Task goal: ${payload.prompt}`,
      ].join("\n");
      const outputs = writePolicy ? [...writePolicy.contract.outputs, resultPath] : [resultPath];
      const acceptance = writePolicy ? [...writePolicy.contract.acceptance, exact ? { kind: "exact_text", path: resultPath, value: exact } : { kind: "non_empty", path: resultPath }] : exact ? [{ kind: "exact_text", path: resultPath, value: exact }] : [{ kind: "non_empty", path: resultPath }];
      const bridgeRequest = {
        task_id: taskId,
        project_id: this.projectIdFactory(cwd),
        instruction,
        workspace: cwd,
        outputs,
        acceptance,
        task_type: writePolicy?.contract.taskType || "generic",
        continue_session: true,
        max_retries: payload.metadata?.maxRetries === 0 ? 0 : 1,
      };
      submitted = true;
      try { bridgeResult = await this.bridgeClient.runTask(bridgeRequest, { signal: abort.signal }); }
      catch (cause) {
        if (!["BRIDGE_UNREACHABLE", "BRIDGE_PROTOCOL_ERROR"].includes(cause.code) || abort.signal.aborted) throw cause;
        receiptSource = "task_lookup";
        bridgeResult = await this.#awaitBridgeTerminal(taskId, Math.max(1, timeoutMs - (this.now() - startedAt)));
        if (!bridgeResult) throw codedError("DEEPSEEK_RECEIPT_UNKNOWN", `No terminal receipt for bridge task ${taskId}; the task was not resubmitted`);
      }
      // Late completion is auditable, but no output can be committed once the Host stopped the task.
      if (!state.timedOut && !state.cancelled && this.now() - startedAt >= timeoutMs) {
        state.timedOut = true;
        // A confirmed terminal task has already released its session. Do not cancel a successor.
        if (!isExactTerminal(bridgeResult, taskId, state.sessionId)) state.cancelPromise = this.#requestCancel(state);
      }
      if (state.timedOut || state.cancelled) throw codedError("DEEPSEEK_HOST_STOPPED", "Host stopped this task");
      if (context[HOST_BRIDGE_DISPATCH] && (bridgeResult?.task_id !== taskId
          || (bridgeResult.session_id != null && bridgeResult.session_id !== state.sessionId))) {
        throw codedError("DEEPSEEK_RECEIPT_UNKNOWN", `The bridge did not acknowledge the assigned task ${taskId}`);
      }
      let reviewChanges;
      if (writePolicy) {
        const after = snapshotWorkspace(cwd, { maxFiles: this.maxSnapshotFiles, maxBytes: this.maxSnapshotBytes, rejectSymlinks: false });
        const changedFiles = changedWorkspaceFiles(beforeSnapshot, after);
        const unauthorized = changedFiles.filter((entry) => !writePolicy.allowedChanges.has(entry));
        const symlinks = [...after.files.entries()].filter(([, entry]) => entry.type === "symlink").map(([relative]) => relative);
        changeEvidence = { changedFiles, unauthorized, symlinks };
        if (unauthorized.length || symlinks.length) {
          rollbackWorkspace(beforeSnapshot); rolledBack = true;
          return this.#result(context, taskId, "ERROR", "", [], null, startedAt, { code: "DEEPSEEK_WRITE_SCOPE_VIOLATION", message: "Worker changed a path outside the Host-approved write scope" }, state, bridgeResult, { ...changeEvidence, rolledBack: true });
        }
        if (bridgeResult.status !== "completed" || bridgeResult.validation?.passed !== true) { rollbackWorkspace(beforeSnapshot); rolledBack = true; }
        else reviewChanges = captureReviewChanges(writePolicy.contract.allowedChanges, changedFiles, beforeSnapshot, after);
      }
      if (bridgeResult.status === "cancelled") {
        const statusReceipt = bridgeResult.task_id === taskId && bridgeResult.session_id === state.sessionId ? { status: "cancelled" } : null;
        return this.#result(context, taskId, "CANCELLED", "", [], null, startedAt, { code: "DEEPSEEK_BRIDGE_CANCELLED", message: "Bridge task was cancelled" }, state, statusReceipt, writePolicy ? { ...changeEvidence, rolledBack } : null);
      }
      if (bridgeResult.status !== "completed" || bridgeResult.validation?.passed !== true) return this.#result(context, taskId, "ERROR", bridgeResult.assistant_text || "", [], null, startedAt, { code: "DEEPSEEK_BRIDGE_TASK_FAILED", message: bridgeResult.error || `Bridge status ${bridgeResult.status}` }, state, bridgeResult);
      const artifacts = this.#verifiedArtifacts(cwd, bridgeResult.artifacts || []);
      const responseArtifact = artifacts.find((artifact) => artifact.path === resultPath);
      if (!responseArtifact) {
        if (writePolicy && !rolledBack) {
          const after = snapshotWorkspace(cwd, { maxFiles: this.maxSnapshotFiles, maxBytes: this.maxSnapshotBytes, rejectSymlinks: false });
          rollbackWorkspace(beforeSnapshot); rolledBack = true;
        }
        return this.#result(context, taskId, "ERROR", "", artifacts, null, startedAt, { code: "DEEPSEEK_RESPONSE_ARTIFACT_UNVERIFIED", message: "Bridge completed without a verified response artifact" }, state, bridgeResult, writePolicy ? { ...(changeEvidence || {}), rolledBack: true } : null);
      }
      if (writePolicy) {
        const missing = writePolicy.contract.outputs.filter((expected) => !artifacts.some((artifact) => artifact.path === expected));
        if (missing.length) {
          const after = snapshotWorkspace(cwd, { maxFiles: this.maxSnapshotFiles, maxBytes: this.maxSnapshotBytes, rejectSymlinks: false });
          rollbackWorkspace(beforeSnapshot); rolledBack = true;
          return this.#result(context, taskId, "ERROR", "", [], null, startedAt, { code: "DEEPSEEK_REQUIRED_ARTIFACT_UNVERIFIED", message: `Bridge omitted required artifacts: ${missing.join(", ")}` }, state, bridgeResult, { ...(changeEvidence || {}), rolledBack: true });
        }
      }
      let output = fs.readFileSync(workspacePath(cwd, resultPath), "utf8");
      let parsedReview = null;
      if (requirements.includes("review")) {
        parsedReview = parseReviewResponse(output);
        if (!parsedReview.valid) return this.#result(context, taskId, "ERROR", output, artifacts, null, startedAt, { code: "REVIEW_SCHEMA_INVALID", message: parsedReview.errors.join(", ") }, state, bridgeResult, changeEvidence);
        output = JSON.stringify(parsedReview.value);
      }
      const success = this.#result(context, taskId, "SUCCESS", output, artifacts, null, startedAt, null, state, bridgeResult, changeEvidence);
      if (reviewChanges) success.metadata.reviewChanges = reviewChanges;
      if (parsedReview?.valid) success.metadata.review = parsedReview.value;
      return success;
    } catch (cause) {
      if (state.timedOut || state.cancelled) {
        clearTimeout(timer);
        const acknowledgement = await state.cancelPromise;
        state.stopEvidence = {
          cancelRequested: state.cancelRequested === true,
          cancelAcknowledged: Boolean(state.sessionId && acknowledgement?.session_id === state.sessionId && acknowledgement.status === "cancel_requested"),
          terminalSource: null, bridgeStatus: null, processCleanupVerified: null,
        };
        if (submitted && state.sessionId) {
          const hasReceipt = isExactTerminal(bridgeResult, taskId, state.sessionId);
          const receipt = hasReceipt ? bridgeResult : await this.#awaitBridgeTerminal(taskId, 2_000, state.sessionId);
          if (isExactTerminal(receipt, taskId, state.sessionId)) {
            state.stopEvidence.terminalSource = hasReceipt ? receiptSource : "task_lookup";
            state.stopEvidence.bridgeStatus = receipt.status;
          }
        }
      }
      if (beforeSnapshot && !rolledBack && (cause.code !== "DEEPSEEK_RECEIPT_UNKNOWN" || state.stopEvidence?.bridgeStatus)) {
        try {
          try {
            const after = snapshotWorkspace(cwd, { maxFiles: this.maxSnapshotFiles, maxBytes: this.maxSnapshotBytes, rejectSymlinks: false });
            changeEvidence = { changedFiles: changedWorkspaceFiles(beforeSnapshot, after), rolledBack: false };
          } catch (snapshotCause) {
            changeEvidence = { changedFiles: [], snapshotError: snapshotCause?.code || "DEEPSEEK_WORKSPACE_SNAPSHOT_LIMIT", rolledBack: false };
          }
          rollbackWorkspace(beforeSnapshot); rolledBack = true;
          changeEvidence.rolledBack = true;
        } catch (rollbackCause) {
          changeEvidence = { ...changeEvidence, rolledBack: false, rollbackError: "DEEPSEEK_WORKSPACE_ROLLBACK_FAILED" };
          cause = codedError("DEEPSEEK_WORKSPACE_ROLLBACK_FAILED", rollbackCause?.message || String(rollbackCause));
        }
      }
      const status = state.timedOut ? "TIMEOUT" : state.cancelled ? "CANCELLED" : "ERROR";
      const error = status === "TIMEOUT"
        ? { code: "DEEPSEEK_BRIDGE_TIMEOUT", message: `Bridge task exceeded ${timeoutMs} ms` }
        : status === "CANCELLED"
          ? { code: "DEEPSEEK_BRIDGE_CANCELLED", message: "Bridge task was cancelled" }
          : { code: cause?.code || "DEEPSEEK_BRIDGE_ERROR", message: cause?.message || String(cause) };
      return this.#result(context, taskId, status, "", [], null, startedAt, error, state, null, changeEvidence);
    } finally {
      if (timer) clearTimeout(timer);
      this.active.delete(taskId);
    }
  }

  async cancel(taskId) {
    const state = this.active.get(taskId);
    if (!state) return false;
    state.cancelled = true;
    // No remote task exists yet; abort the pending session request immediately.
    if (!state.sessionId) state.abort?.abort();
    state.cancelPromise ??= this.#requestCancel(state);
    await state.cancelPromise;
    return true;
  }

  async cleanup() {
    const taskIds = [...this.active.keys()];
    await Promise.all(taskIds.map((taskId) => this.cancel(taskId)));
    return taskIds.length;
  }

  async #runToolFreeReview(payload, context, cwd, startedAt) {
    const taskId = payload.taskId;
    let reviewPackage;
    try { reviewPackage = validateReviewPackage(payload.metadata?.reviewPackage); }
    catch (cause) { return this.#result(context, taskId, "ERROR", "", [], null, startedAt, { code: "REVIEW_PACKAGE_INVALID", message: cause?.message || String(cause) }); }
    const profile = payload.metadata?.resolvedExecutionProfile;
    if (profile?.id !== "reviewer_safe" || profile?.permissions?.filesystem !== "none" || profile?.permissions?.command !== "none" || profile?.permissions?.write !== false) {
      return this.#result(context, taskId, "ERROR", "", [], null, startedAt, { code: "TOOL_FREE_PROFILE_REQUIRED", message: "tool_free_review requires the Host-resolved reviewer_safe profile" });
    }
    if (typeof this.bridgeClient.promptSession !== "function") return this.#result(context, taskId, "ERROR", "", [], null, startedAt, { code: "TOOL_OBSERVABILITY_UNAVAILABLE", message: "Bridge direct prompt event observation is unavailable" });
    const abort = new AbortController();
    const state = { taskId, sessionId: null, cancelled: false, timedOut: false, cancelPromise: null, abort };
    const timeoutMs = Number.isFinite(payload.timeoutMs) && payload.timeoutMs > 0 ? payload.timeoutMs : 30_000;
    this.active.set(taskId, state);
    let timer = null;
    try {
      timer = setTimeout(() => {
        state.timedOut = true; state.cancelPromise = this.#requestCancel(state); void state.cancelPromise; abort.abort();
      }, timeoutMs);
      const session = await this.bridgeClient.createSession({ project_id: this.projectIdFactory(cwd), workspace: cwd, continue_session: true }, { signal: abort.signal });
      state.sessionId = session.session_id;
      if (state.cancelled || state.timedOut) { state.cancelPromise = this.#requestCancel(state); throw new Error("Session arrived after task stopped"); }
      const direct = await this.bridgeClient.promptSession(state.sessionId, makeReviewPrompt(reviewPackage), { timeoutSeconds: Math.max(1, Math.ceil(timeoutMs / 1_000)), signal: abort.signal });
      const events = Array.isArray(direct?.events) ? direct.events : [];
      const toolInvocationEvents = events.filter((event) => event?.event === "tool_call" || event?.event === "tool_call_update");
      const observability = { mode: "acp-events", eventCount: events.length, toolInvocationEvents };
      const toolFree = assessToolFreeObservability(observability);
      const parsed = parseReviewResponse(direct?.assistant_text || "");
      if (state.timedOut) return this.#result(context, taskId, "TIMEOUT", "", [], null, startedAt, { code: "DEEPSEEK_BRIDGE_TIMEOUT", message: `Tool-free review exceeded ${timeoutMs} ms` }, state);
      if (state.cancelled) return this.#result(context, taskId, "CANCELLED", "", [], null, startedAt, { code: "DEEPSEEK_BRIDGE_CANCELLED", message: "Tool-free review was cancelled" }, state);
      if (!toolFree.passed) {
        const code = toolFree.reason === "TOOL_INVOCATION_OBSERVED" ? "TOOL_FREE_POLICY_VIOLATION" : "TOOL_OBSERVABILITY_UNAVAILABLE";
        const failure = this.#result(context, taskId, "ERROR", direct?.assistant_text || "", [], null, startedAt, { code, message: toolFree.reason }, state);
        failure.metadata.toolFreeObservability = observability; return failure;
      }
      if (!parsed.valid) {
        const failure = this.#result(context, taskId, "ERROR", direct?.assistant_text || "", [], null, startedAt, { code: "REVIEW_SCHEMA_INVALID", message: parsed.errors.join(", ") }, state);
        failure.metadata.toolFreeObservability = observability; return failure;
      }
      const success = this.#result(context, taskId, "SUCCESS", JSON.stringify(parsed.value), [], null, startedAt, null, state);
      success.metadata.toolFreeObservability = observability;
      success.metadata.review = parsed.value;
      success.metadata.stopReason = direct?.stop_reason || null;
      return success;
    } catch (cause) {
      if (state.cancelPromise) { try { await state.cancelPromise; } catch {} }
      const status = state.timedOut ? "TIMEOUT" : state.cancelled ? "CANCELLED" : "ERROR";
      const error = status === "TIMEOUT" ? { code: "DEEPSEEK_BRIDGE_TIMEOUT", message: `Tool-free review exceeded ${timeoutMs} ms` }
        : status === "CANCELLED" ? { code: "DEEPSEEK_BRIDGE_CANCELLED", message: "Tool-free review was cancelled" }
          : { code: cause?.code || "DEEPSEEK_BRIDGE_ERROR", message: cause?.message || String(cause) };
      return this.#result(context, taskId, status, "", [], null, startedAt, error, state);
    } finally {
      if (timer) clearTimeout(timer);
      this.active.delete(taskId);
    }
  }

  #verifiedArtifacts(cwd, artifactPaths) {
    const root = path.resolve(cwd);
    return artifactPaths.flatMap((artifactPath) => {
      if (typeof artifactPath !== "string") return [];
      const absolute = path.resolve(artifactPath);
      if (absolute !== root && !absolute.startsWith(`${root}${path.sep}`)) return [];
      if (!fs.existsSync(absolute) || !fs.statSync(absolute).isFile()) return [];
      return [{ path: path.relative(root, absolute).split(path.sep).join("/"), kind: "file", verified: true }];
    });
  }

  #writePolicy(payload, context, cwd, resultPath) {
    const requirements = Array.isArray(context.requirements) ? context.requirements : [];
    const profile = payload.metadata?.resolvedExecutionProfile;
    const requested = requirements.some((capability) => capability === "filesystem_write" || capability === "coding");
    if (!requested && !payload.metadata?.workerContract) return null;
    if (!requested) throw codedError("DEEPSEEK_WRITE_CAPABILITY_REQUIRED", "A workerContract requires filesystem_write or coding capability");
    if (profile?.permissions?.filesystem !== "workspace-write") throw codedError("DEEPSEEK_WRITE_PROFILE_REQUIRED", "Writable tasks require a workspace-write execution profile");
    if (!this.writableRoots.some((root) => path.resolve(root) !== path.resolve(cwd) && isPathInside(root, cwd))) throw codedError("DEEPSEEK_WRITABLE_ROOT_DENIED", "Writable task workspace must be a child of a Host-controlled root");
    let contract;
    try { contract = normalizeWorkerContract(payload.metadata?.workerContract); }
    catch (cause) { throw codedError("DEEPSEEK_INVALID_WORKER_CONTRACT", cause.message); }
    const allowedChanges = new Set([...contract.allowedChanges, resultPath]);
    return { contract, allowedChanges };
  }

  async #requestCancel(state) {
    if (!state.sessionId) return { status: "not_active" };
    state.cancelRequested = true;
    try { return await this.bridgeClient.cancelSession(state.sessionId, { signal: AbortSignal.timeout(2_000) }); } catch { return { status: "cancel_failed" }; }
  }

  async #awaitBridgeTerminal(taskId, timeoutMs = 2_000, sessionId) {
    if (typeof this.bridgeClient.getTask !== "function") return;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const task = await this.bridgeClient.getTask(taskId, { signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())) });
        if (task?.task_id !== taskId || (sessionId && task.session_id !== sessionId)) return;
        if (["completed", "failed", "cancelled"].includes(task.status)) return task;
      } catch { return; }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  #result(context, taskId, status, output, artifacts, usage, startedAt, error, state = {}, bridgeResult = null, executionEvidence = null) {
    return {
      status,
      output,
      artifacts,
      usage,
      durationMs: this.now() - startedAt,
      error,
      metadata: {
        bridgeTaskId: bridgeResult?.task_id || taskId || null,
        bridgeSessionId: bridgeResult?.session_id || state.sessionId || null,
        bridgeStatus: bridgeResult?.status || state.stopEvidence?.bridgeStatus || null,
        ...(state.stopEvidence ? { stopEvidence: state.stopEvidence } : {}),
        validationPassed: bridgeResult?.validation?.passed ?? null,
        commandReceipts: Array.isArray(bridgeResult?.command_receipts) ? bridgeResult.command_receipts : [],
        sourceTaskId: context.taskId || null,
        timeoutCancelRequested: Boolean(state.timedOut && state.cancelRequested),
        ...(executionEvidence ? { changedFiles: executionEvidence.changedFiles || [], writeScope: executionEvidence } : {}),
      },
    };
  }
}

module.exports = { DeepSeekHarnessWorkerAdapter, changedWorkspaceFiles, exactReply, projectIdFor, rollbackWorkspace, safeSegment, snapshotWorkspace, workspacePath };
