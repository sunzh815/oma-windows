"use strict";

function toStandardPlan({ planId, goal, tasks, plannedBy }) {
  if (!planId || !goal || !Array.isArray(tasks)) throw new TypeError("planId, goal, and tasks are required");
  return { planId, goal, ...(plannedBy ? { plannedBy } : {}), tasks: tasks.map((task) => ({
    taskId: task.taskId || task.title, goal: task.goal || task.description, role: task.role || "owner",
    preferredAgent: task.preferredAgent ?? task.assignee ?? null, requires: [...(task.requires || [])], dependsOn: [...(task.dependsOn || [])],
    ...(task.executionProfile ? { executionProfile: task.executionProfile } : {}),
    ...(task.workerContract ? { workerContract: JSON.parse(JSON.stringify(task.workerContract)) } : {}),
    ...(task.testContract !== undefined ? { testContract: structuredClone(task.testContract) } : {}),
    ...(task.analysisContract !== undefined ? { analysisContract: structuredClone(task.analysisContract) } : {}),
    ...(task.reviewsTaskId ? { reviewsTaskId: task.reviewsTaskId } : {}),
  })) };
}

module.exports = { toStandardPlan };
