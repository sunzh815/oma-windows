"use strict";

const { evaluateCapability } = require("./status.js");
const { VALID_ROLES, evaluateExecutionProfile } = require("../profiles/execution-profiles.js");

function validateTaskRequirements(task) {
  if (!task || typeof task.taskId !== "string" || !task.taskId) throw new TypeError("Task taskId is required");
  if (!VALID_ROLES.has(task.role)) throw new TypeError(`Invalid task role: ${task.role}`);
  if (!Array.isArray(task.requires)) throw new TypeError("Task requires must be an array");
  return task;
}

function evaluateAgentEligibility(agent, task, registry, runtimeVersion = agent.runtime.detectedVersion) {
  validateTaskRequirements(task);
  const missing = [];
  if (!agent.roles.includes(task.role)) missing.push(`role:${task.role}`);
  for (const capability of task.requires) {
    const result = evaluateCapability(agent.capabilities[capability], capability, runtimeVersion);
    if (!result.eligible) missing.push(`${capability}:${result.reason}`);
  }
  if (task.executionProfile) {
    const profile = registry.profiles[task.executionProfile];
    if (!profile) throw new TypeError(`Unknown execution profile: ${task.executionProfile}`);
    const result = evaluateExecutionProfile(agent, profile, runtimeVersion);
    if (result.status !== "AVAILABLE") missing.push(...result.missingCapabilities.map((capability) => `profile:${capability}`));
  }
  return { agentId: agent.id, eligible: missing.length === 0, missing, priority: agent.priority };
}

function eligibleAgents(registry, task) {
  validateTaskRequirements(task);
  return Object.values(registry.agents).map((agent) => evaluateAgentEligibility(agent, task, registry))
    .filter((result) => result.eligible).sort((a, b) => b.priority - a.priority || a.agentId.localeCompare(b.agentId));
}

function selectSingleOwner(registry, task) {
  const candidates = eligibleAgents(registry, task);
  return candidates.length === 0 ? null : candidates[0];
}

function validateReviewerAssignment({ ownerAgentId, reviewerAgentId }) {
  if (!ownerAgentId || !reviewerAgentId) throw new TypeError("Owner and reviewer are required");
  return { valid: ownerAgentId !== reviewerAgentId, reason: ownerAgentId === reviewerAgentId ? "REVIEWER_MUST_NOT_EQUAL_OWNER" : null };
}

module.exports = { eligibleAgents, evaluateAgentEligibility, selectSingleOwner, validateReviewerAssignment, validateTaskRequirements };
