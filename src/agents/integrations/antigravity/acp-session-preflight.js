"use strict";

const { isDeepStrictEqual: same } = require("node:util");
const { normalizeSessionContract, sessionScopeAllowed } = require("../../../execution/session-contract");
const installed = new WeakSet();
const requiresSession = t => t.agentId === "antigravity" &&
  (Object.hasOwn(t, "sessionContract") || t.requirements?.includes("persistent_session"));

function requireMatch(ok) {
  if (!ok) throw Object.assign(new Error("Session dispatch differs from the admitted task"),{code:"SESSION_PREFLIGHT_BINDING_MISMATCH"});
}

function sessionPreflightProjection(prepared, store) {
  if (!prepared.tasks.some(requiresSession)) return prepared;
  const run = store.getRun(prepared.runId), plan = run?.resolvedPlan;
  requireMatch(run?.runId === prepared.runId && run.status === "RUNNING" && plan?.planId === prepared.planId);
  const tasks = prepared.tasks.map(task => {
    if (!requiresSession(task)) return task;
    const rows = plan.tasks.filter(t=>t.taskId===task.taskId);
    requireMatch(rows.length===1);
    const row=rows[0], scheduled=task.omaTask;
    requireMatch(row.sessionContract && row.resolvedAssignment?.resolvedOwner===task.agentId &&
      row.resolvedAssignment?.resolvedAgent===task.agentId && row.role===task.role && sessionScopeAllowed(row) &&
      sessionScopeAllowed({...task,requires:task.requirements}) && same(task.requirements,row.requires) &&
      task.goal===row.goal && same(task.dependsOn,row.dependsOn || []) &&
      scheduled?.assignee===task.agentId && scheduled.title===row.taskId && scheduled.description===row.goal &&
      scheduled.role===row.role && same(scheduled.dependsOn,task.dependsOn));
    const sessionContract=normalizeSessionContract(row.sessionContract);
    requireMatch(!Object.hasOwn(task,"sessionContract") || same(task.sessionContract,sessionContract));
    return {...task,sessionContract};
  });
  return {...prepared,tasks};
}

// Augment only the input to the existing authorization check. The bridge still
// executes its original prepared task and the adapter binds it independently.
function installAcpSessionPreflight(policy, store) {
  if (installed.has(policy)) return;
  const original=policy.preflightResolvedPlan.bind(policy);
  policy.preflightResolvedPlan=prepared=>original(sessionPreflightProjection(prepared,store));
  installed.add(policy);
}

module.exports={installAcpSessionPreflight,sessionPreflightProjection};
