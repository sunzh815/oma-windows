"use strict";

const scope = Object.freeze({ contract: "sessionContract", platform: "win32", tools: "none", filesystem: "none",
  binding: "run-task-owner-workspace", resume: "native-exact-id", maxTurns: 4, maxDurationMs: 90000 });

function normalizeSessionContract(value) {
  const prompts = value?.followUps;
  if (!value || Object.keys(value).length !== 1 || !Array.isArray(prompts) || prompts.length < 1 || prompts.length >= scope.maxTurns
      || prompts.some(p => typeof p !== "string" || !p.trim()) || Buffer.byteLength(JSON.stringify(prompts)) > 32768)
    throw new TypeError("sessionContract requires 1 to 3 bounded text followUps");
  return { followUps: [...prompts] };
}
function sessionScopeAllowed(task) {
  const requires = task.requires || task.requirements;
  return task.role === "owner" && !task.executionProfile && !task.testContract && !task.workerContract && !task.analysisContract
    && Array.isArray(requires) && requires.includes("persistent_session")
    && requires.every(c => ["persistent_session", "structured_response", "reasoning", "transport", "timeout", "cancel", "process_cleanup", "oma_task_execution"].includes(c));
}
function matchingSessionGrant(value) {
  return value && Object.keys(value).length === Object.keys(scope).length && Object.keys(scope).every(k => value[k] === scope[k]);
}
module.exports = { scope, normalizeSessionContract, sessionScopeAllowed, matchingSessionGrant };
