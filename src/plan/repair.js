"use strict";

function createTargetedRepairTask({ repairTaskId, reviewedTask, reviewTask, reviewedAssignment, goal, issues = [] }) {
  if (!repairTaskId || typeof repairTaskId !== "string") throw new TypeError("repairTaskId is required");
  if (!reviewedTask?.taskId || !reviewTask?.taskId || reviewTask.role !== "reviewer") throw new TypeError("A reviewed task and its reviewer task are required");
  if (reviewTask.reviewsTaskId !== reviewedTask.taskId) throw new TypeError("Reviewer task must review the supplied task");
  if (!reviewedAssignment?.resolvedOwner) throw new TypeError("Repair must be bound to the original resolved owner");
  if (!Array.isArray(issues)) throw new TypeError("issues must be an array");
  return {
    taskId: repairTaskId,
    goal: goal || `Targeted repair for ${reviewedTask.taskId}`,
    role: "owner",
    preferredAgent: reviewedAssignment.resolvedOwner,
    ...(reviewedTask.sessionContract ? { sessionContract: structuredClone(reviewedTask.sessionContract) } : {}),
    requires: [...reviewedTask.requires],
    ...(reviewedTask.executionProfile ? { executionProfile: reviewedTask.executionProfile } : {}),
    ...(reviewedTask.workerContract ? { workerContract: JSON.parse(JSON.stringify(reviewedTask.workerContract)) } : {}),
    ...(reviewedTask.testContract ? { testContract: structuredClone(reviewedTask.testContract) } : {}),
    ...(reviewedTask.analysisContract ? { analysisContract: structuredClone(reviewedTask.analysisContract) } : {}),
    dependsOn: [reviewTask.taskId],
    repairOf: reviewedTask.taskId,
    reviewSource: reviewTask.taskId,
    issues: [...issues],
  };
}

module.exports = { createTargetedRepairTask };
