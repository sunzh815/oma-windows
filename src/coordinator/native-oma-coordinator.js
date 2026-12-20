"use strict";

const { toStandardPlan } = require("./coordinator-contract.js");

class NativeOmaCoordinatorAdapter {
  toStandardPlan({ planId, goal, planArtifact }) {
    if (!planArtifact || !Array.isArray(planArtifact.tasks)) throw new TypeError("A native OMA PlanArtifact is required");
    return toStandardPlan({ planId, goal: goal || planArtifact.goal,
      plannedBy: { coordinatorId: "oma-native", type: "native", client: "oma-control-center", callerRole: "coordinator" },
      tasks: planArtifact.tasks.map((task) => ({
        taskId: task.id || task.title, goal: task.description, role: task.role || "owner", preferredAgent: task.assignee || null,
        requires: task.requires?.requiredCapabilities || [], dependsOn: task.dependsOn || [], executionProfile: task.executionProfile,
        workerContract: task.workerContract, testContract: task.testContract, reviewsTaskId: task.reviewsTaskId,
        analysisContract: task.analysisContract,
      })) });
  }

  validate(planArtifact, gateway) { return gateway.validatePlan({ client: "oma-control-center" }, this.toStandardPlan(planArtifact)); }
}

module.exports = { NativeOmaCoordinatorAdapter };
