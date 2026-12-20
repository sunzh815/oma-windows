"use strict";

const { randomUUID } = require("node:crypto");
const { clone, validatePlan } = require("./plan-validation.js");
const { MemoryRunStore } = require("./run-store.js");
const { BridgeDispatchPolicy } = require("../agents/capability/bridge-dispatch.js");
const { registryForRuntimeContracts } = require("../agents/registry/runtime-contract-grants.js");
const { hostWithAnalysisDispatch } = require("../execution/host-analysis-dispatch.js");

/**
 * Plan admission plus run bookkeeping.
 *
 * Run records live behind a {@link RunStore} rather than a process-local `Map`,
 * so a host can choose durable storage without this class touching the
 * filesystem. Omitting `runStore` keeps the original in-memory behaviour.
 */
class PlanSubmissionHost {
  constructor(registry, { executionBridge, runStore } = {}) {
    if (!registry || typeof registry !== "object") throw new TypeError("A capability registry is required");
    executionBridge = hostWithAnalysisDispatch(executionBridge);
    const directRuntimes = !executionBridge?.capabilityGate && executionBridge?.runtimeRegistry;
    this.registry = registryForRuntimeContracts(registry, directRuntimes, executionBridge);
    this.executionBridge = executionBridge || null;
    this.dispatchPolicy = directRuntimes ? new BridgeDispatchPolicy(this.registry, directRuntimes) : null;
    this.runStore = runStore || new MemoryRunStore();
  }

  validatePlan(plan) { return validatePlan(this.registry, plan, this.dispatchPolicy); }

  submitPlan(plan) {
    const validation = this.validatePlan(plan);
    if (!validation.valid) return { status: "PLAN_VALIDATION_FAILED", validation };
    return { status: "PLAN_ACCEPTED", resolvedPlan: clone(validation.resolvedPlan) };
  }

  runPlan(plan) {
    const submission = this.submitPlan(plan);
    if (submission.status !== "PLAN_ACCEPTED") return submission;
    const runId = randomUUID();
    const record = {
      runId,
      status: "READY_FOR_SCHEDULER",
      createdAt: new Date().toISOString(),
      resolvedPlan: clone(submission.resolvedPlan),
    };
    this.runStore.putRun(record);
    return clone(record);
  }

  getRun(runId) {
    return this.runStore.getRun(runId);
  }

  setRunAttribution(runId, { createdBy, parentRunId = null, planningUsage = null }) {
    const updated = this.runStore.updateRun(runId, (record) => {
      record.createdBy = clone(createdBy);
      record.parentRunId = parentRunId;
      record.planningUsage = planningUsage;
    });
    if (!updated) throw new Error("Run not found");
    return updated;
  }

  async executeRun(runId) {
    const record = this.runStore.getRun(runId);
    if (!record) return { status: "RUN_NOT_FOUND" };
    if (!this.executionBridge) throw new Error("No execution bridge is configured");
    if (record.status !== "READY_FOR_SCHEDULER") return clone(record);
    this.runStore.updateRun(runId, (current) => {
      current.status = "RUNNING";
      current.startedAt = new Date().toISOString();
    });
    let result;
    try {
      result = await this.executionBridge.execute(record.resolvedPlan, { runId, dispatchPolicy: this.dispatchPolicy });
    } catch (cause) {
      result = { runId, planId: record.resolvedPlan.planId, status: "FAILED", finishedAt: new Date().toISOString(),
        error: { code: cause.code || "OMA_EXECUTION_ERROR", message: cause.message }, tasks: [], trace: [] };
    }
    return this.runStore.updateRun(runId, (current) => {
      current.executionResult = result;
      current.status = result.status;
      current.finishedAt = result.finishedAt;
    });
  }

  cancelRun(runId) {
    const record = this.runStore.getRun(runId);
    if (!record) return { cancelled: false, reason: "RUN_NOT_FOUND" };
    if (record.status === "RUNNING") {
      if (!this.executionBridge) return { cancelled: false, runId, status: record.status };
      return this.executionBridge.cancel(runId).then((cancelled) => ({ cancelled: Boolean(cancelled), runId, status: record.status }));
    }
    if (record.status !== "READY_FOR_SCHEDULER") return { cancelled: false, runId, status: record.status };
    this.runStore.updateRun(runId, (current) => {
      current.status = "CANCELLED";
      current.cancelledAt = new Date().toISOString();
    });
    return { cancelled: true, runId, status: "CANCELLED" };
  }
}

module.exports = { PlanSubmissionHost };
