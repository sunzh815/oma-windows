"use strict";

const { HOST_BRIDGE_DISPATCH } = require("../../capability/bridge-dispatch");
const { validateReviewPackage } = require("../../../workflow/tool-free-review");
const { reviewScope } = require("./acp-bounded-review-candidate");

const fields = new Set(["schemaVersion","taskId","objective","acceptanceCriteria","changedFiles","diff","testEvidence","executionEvidence","knownConstraints"]);
const transportRequirements = ["transport","structured_response","process_cleanup"];
const approvals = ["review","tool_free_review"];
const permitted = new Set([...transportRequirements, ...approvals]);
const denied = code => ({ status: "ERROR", response:"", error:{code,message:code}, artifacts:[] });

// The caller supplies the Host approval lookup. No registry record, activation,
// or dispatchable capability is created by constructing this delivery boundary.
function createBoundedReviewDelivery({ candidate, getApprovedRoute = () => null }) {
  function binding() {
    const route = getApprovedRoute();
    if (!route || route.transport !== "acp" || route.profile !== reviewScope.profile ||
        route.outputFormatRevision !== reviewScope.outputFormatRevision ||
        !/^agy-acp-review-[0-9TZ-]+-[a-f0-9]{8}$/.test(route.evidenceId) ||
        !Array.isArray(route.capabilities) || route.capabilities.length !== approvals.length ||
        !approvals.every(cap => route.capabilities.includes(cap))) return null;
    return route;
  }
  async function runTask(task, context = {}) {
    const route = binding();
    if (!route) return denied("ACP_BOUNDED_REVIEW_ROUTE_NOT_APPROVED");
    const evidenceId = route.evidenceId;
    const meta = task.metadata;
    if (context[HOST_BRIDGE_DISPATCH] !== true || task.executionProfile !== "reviewer_safe" || context.agentId !== "antigravity" ||
        meta?.role !== "reviewer" || !meta.originalTaskId || meta.reviewPackage?.taskId !== meta.originalTaskId ||
        !meta.reviewedOwnerAgentId || meta.reviewedOwnerAgentId === context.agentId || meta.nestedOmaRun ||
        meta.testContract || meta.workerContract || !Array.isArray(context.requirements) ||
        !["transport","structured_response",...approvals].every(cap => context.requirements.includes(cap)) ||
        context.requirements.some(cap => !permitted.has(cap))) {
      return denied("ACP_REVIEW_HOST_ASSIGNMENT_REQUIRED");
    }
    let reviewPackage;
    try {
      reviewPackage = validateReviewPackage(meta.reviewPackage);
      if (Object.keys(reviewPackage).some(key => !fields.has(key))) return denied("REVIEW_PACKAGE_UNDECLARED_FIELD");
    } catch { return denied("REVIEW_PACKAGE_INVALID"); }
    // The qualified candidate derives its entire model input from this package.
    // No free-form Plan goal, caller-supplied cwd or unrelated metadata is forwarded.
    const result = await candidate.runTask({taskId:task.taskId,timeoutMs:Math.min(task.timeoutMs,reviewScope.timeoutMs),executionProfile:"reviewer_safe",
      metadata:{role:"reviewer",reviewedOwnerAgentId:meta.reviewedOwnerAgentId,reviewPackage}},
    {abortSignal:context.abortSignal,requirements:[...new Set([...context.requirements,...transportRequirements])]});
    const live = binding();
    if (!live || live.evidenceId !== evidenceId) {
      return { ...result,...denied("ACP_BOUNDED_REVIEW_ROUTE_CHANGED") };
    }
    return result;
  }
  return {runTask, cancel:taskId => candidate.cancel(taskId)};
}
module.exports = { createBoundedReviewDelivery };
