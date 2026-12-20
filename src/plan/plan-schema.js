"use strict";
const { normalizeSessionContract, sessionScopeAllowed } = require("../execution/session-contract");

const { VALID_ROLES } = require("../agents/profiles/execution-profiles.js");
const { normalizeAnalysisContract, analysisContractScopeAllowed } = require("../execution/analysis-contract");
const { normalizeWorkerContract, normalizeTestContract, testContractScopeAllowed } = require("../execution/workspace-contract.js");

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function schemaErrors(plan) {
  const errors = [];
  if (!isObject(plan)) return [{ code: "INVALID_PLAN", message: "Plan must be an object" }];
  if (typeof plan.planId !== "string" || !plan.planId.trim()) errors.push({ code: "INVALID_PLAN_ID", message: "planId must be a non-empty string" });
  if (typeof plan.goal !== "string" || !plan.goal.trim()) errors.push({ code: "INVALID_PLAN_GOAL", message: "goal must be a non-empty string" });
  if (!Array.isArray(plan.tasks) || plan.tasks.length === 0) return [...errors, { code: "INVALID_TASKS", message: "tasks must be a non-empty array" }];

  for (const task of plan.tasks) {
    const taskId = typeof task?.taskId === "string" ? task.taskId : null;
    const prefix = taskId ? { taskId } : {};
    if (!isObject(task)) {
      errors.push({ code: "INVALID_TASK", message: "Each task must be an object" });
      continue;
    }
    if (!taskId || !taskId.trim()) errors.push({ code: "INVALID_TASK_ID", ...prefix, message: "taskId must be a non-empty string" });
    if (typeof task.goal !== "string" || !task.goal.trim()) errors.push({ code: "INVALID_TASK_GOAL", ...prefix, message: "goal must be a non-empty string" });
    if (!VALID_ROLES.has(task.role)) errors.push({ code: "INVALID_TASK_ROLE", ...prefix, message: `Unsupported role: ${task.role}` });
    if (!Array.isArray(task.requires)) errors.push({ code: "INVALID_TASK_REQUIRES", ...prefix, message: "requires must be an array" });
    if (task.sessionContract !== undefined) {
      try { normalizeSessionContract(task.sessionContract); }
      catch (e) { errors.push({ code: "INVALID_SESSION_CONTRACT", ...prefix, message: e.message }); }
      if (!sessionScopeAllowed(task)) errors.push({ code: "SESSION_SCOPE_REQUIRED", ...prefix, message: "A session requires an independent text-only owner task" });
    }
    if (task.dependsOn !== undefined && !Array.isArray(task.dependsOn)) errors.push({ code: "INVALID_TASK_DEPENDENCIES", ...prefix, message: "dependsOn must be an array when provided" });
    if (task.preferredAgent !== undefined && task.preferredAgent !== null && typeof task.preferredAgent !== "string") errors.push({ code: "INVALID_PREFERRED_AGENT", ...prefix, message: "preferredAgent must be a string or null" });
    if (task.executionProfile !== undefined && typeof task.executionProfile !== "string") errors.push({ code: "INVALID_EXECUTION_PROFILE", ...prefix, message: "executionProfile must be a string when provided" });
    if (task.analysisContract !== undefined) {
      try { normalizeAnalysisContract(task.analysisContract); }
      catch (cause) { errors.push({code:"INVALID_ANALYSIS_CONTRACT",...prefix,message:cause.message}); }
      if (!analysisContractScopeAllowed(task)) errors.push({code:"ANALYSIS_CONTRACT_SCOPE_REQUIRED",...prefix,
        message:"A read-only analysis owner or researcher requires repo_analysis, structured_response, and filesystem_read"});
    }
    if (task.workerContract !== undefined) {
      try { normalizeWorkerContract(task.workerContract); }
      catch (cause) { errors.push({ code: "INVALID_WORKER_CONTRACT", ...prefix, message: cause.message }); }
    }
    if (task.testContract !== undefined) {
      try { normalizeTestContract(task.testContract); }
      catch (cause) { errors.push({ code: "INVALID_TEST_CONTRACT", ...prefix, message: cause.message }); }
      if (!testContractScopeAllowed(task)) errors.push({ code: "TEST_CONTRACT_SCOPE_REQUIRED", ...prefix,
        message: "A read-only test owner requires test_execution, command and filesystem_read" });
    }
    if (task.role === "reviewer" && (typeof task.reviewsTaskId !== "string" || !task.reviewsTaskId.trim())) errors.push({ code: "INVALID_REVIEW_TARGET", ...prefix, message: "Reviewer tasks require reviewsTaskId" });
  }
  return errors;
}

function normalizePlan(plan) {
  return {
    planId: plan.planId,
    goal: plan.goal,
    tasks: plan.tasks.map((task) => ({
      taskId: task.taskId,
      goal: task.goal,
      role: task.role,
      preferredAgent: task.preferredAgent ?? null,
      ...(task.sessionContract ? { sessionContract: normalizeSessionContract(task.sessionContract) } : {}),
      requires: [...task.requires],
      executionProfile: task.executionProfile,
      ...(task.workerContract ? { workerContract: normalizeWorkerContract(task.workerContract) } : {}),
      ...(task.analysisContract ? { analysisContract: normalizeAnalysisContract(task.analysisContract) } : {}),
      ...(task.testContract ? { testContract: normalizeTestContract(task.testContract) } : {}),
      dependsOn: [...(task.dependsOn || [])],
      ...(task.reviewsTaskId ? { reviewsTaskId: task.reviewsTaskId } : {}),
    })),
  };
}

module.exports = { normalizePlan, schemaErrors };
