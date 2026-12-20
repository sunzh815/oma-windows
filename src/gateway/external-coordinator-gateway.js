"use strict";

const { CapabilityStatus } = require("../agents/capability/status.js");
const { CapabilityGate, runtimeIdentityFromHealth } = require("../agents/capability/capability-gate.js");
const { GatewayError, resolveCallerContext } = require("./caller-context.js");
const { testReceiptForTask } = require("../execution/test-receipt.js");
const { analysisReceiptForTask } = require("../execution/analysis-receipt");
const { registryForRuntimeContracts } = require("../agents/registry/runtime-contract-grants.js");

function clone(value) { return JSON.parse(JSON.stringify(value)); }
function coordinatorIdentity(context) { return { coordinatorId: context.coordinatorId, type: context.type, client: context.client, sessionId: context.sessionId, callerRole: context.callerRole }; }
function assertCoordinator(context) { if (context.callerRole !== "coordinator") throw new GatewayError("COORDINATOR_PERMISSION_DENIED", "Only configured coordinator callers may use control-plane operations"); }
function assertTopLevel(context) { if (context.parentRunId !== undefined && context.parentRunId !== null) throw new GatewayError("NESTED_RUN_NOT_ALLOWED", "Nested OMA runs are not supported"); }
function safeRuntimeState(value) {
  if (!value || typeof value !== "object") return null;
  return {
    status: value.status || null,
    circuit: value.circuit || null,
    activeCount: Number.isInteger(value.activeCount) ? value.activeCount : 0,
    lastTransitionAt: value.lastTransitionAt || null,
    lastFailure: value.lastFailure ? { code: value.lastFailure.code || null, at: value.lastFailure.at || null } : null,
  };
}
function safeIdentity(value) {
  if (!value) return null;
  return {
    runtimeVersion: value.runtimeVersion || null,
    runtimeFingerprint: value.runtimeFingerprint || null,
    platform: value.platform || null,
    commandTool: value.commandTool || null,
    bindingStatus: value.bindingStatus || null,
  };
}

class ExternalCoordinatorGateway {
  constructor({ planHost, capabilityRegistry, runtimeRegistry, configuredClients }) {
    if (!planHost || !capabilityRegistry || !runtimeRegistry) throw new TypeError("planHost, capabilityRegistry, and runtimeRegistry are required");
    this.planHost = planHost;
    this.capabilityRegistry = registryForRuntimeContracts(capabilityRegistry, planHost.dispatchPolicy && runtimeRegistry, planHost.executionBridge);
    if (planHost.dispatchPolicy) {
      const { applyWorkerRoutes, prepareWorkerAdmission } = require("../agents/registry/worker-route-registry");
      const effective = applyWorkerRoutes(this.capabilityRegistry, runtimeRegistry, planHost.runStore);
      if (effective !== this.capabilityRegistry) {
        this.capabilityRegistry = effective;
        planHost.registry = effective;
        planHost.dispatchPolicy.registry = effective;
        prepareWorkerAdmission(planHost);
      }
    }
    this.runtimeRegistry = runtimeRegistry; this.configuredClients = configuredClients || {};
  }

  caller(input) { return resolveCallerContext(input, this.configuredClients); }

  async getCapabilities(input) {
    const context = this.caller(input); assertCoordinator(context);
    return { dispatchMode: this.planHost.dispatchPolicy ? "BRIDGE_DIRECT" : "QUALIFICATION", agents: await Promise.all(Object.values(this.capabilityRegistry.agents).map(async (agent) => {
      const runtime = this.runtimeRegistry.resolve(agent.id);
      const runtimeState = this.runtimeRegistry.getRuntimeState?.(agent.id) || null;
      const probe = runtime && typeof this.runtimeRegistry.checkHealth === "function"
        ? await this.runtimeRegistry.checkHealth(agent.id)
        : { registered: Boolean(runtime), available: Boolean(runtime), checkedAt: new Date().toISOString(), health: null, reason: runtime ? null : { code: "UNKNOWN_RUNTIME" } };
      const available = this.planHost.dispatchPolicy ? probe.dispatchAvailable ?? probe.available : probe.available;
      const identity = (probe.available || available) ? runtimeIdentityFromHealth(probe.health) : null;
      const gate = new CapabilityGate(this.capabilityRegistry);
      const registryVerifiedCapabilities = Object.entries(agent.capabilities).filter(([, record]) => record.status === CapabilityStatus.VERIFIED).map(([name]) => name);
      const checks = registryVerifiedCapabilities.map(capability => identity
        ? gate.checkCapability({ agentId: agent.id, capability, runtimeIdentity: identity })
        : { capability, eligible: false, status: "UNAVAILABLE", reason: "RUNTIME_IDENTITY_UNAVAILABLE" });
      const verifiedCapabilities = checks.filter(check => check.eligible).map(check => check.capability);
      const routeCapabilities = probe.health?.dispatchableCapabilities;
      const allowedOnBridge = Array.isArray(routeCapabilities)
        ? registryVerifiedCapabilities.filter(capability => routeCapabilities.includes(capability)) : registryVerifiedCapabilities;
      const dispatchableCapabilities = this.planHost.dispatchPolicy ? (available ? allowedOnBridge : []) : verifiedCapabilities;
      const contractScopes = Object.fromEntries(dispatchableCapabilities.filter(name => agent.capabilities[name].scope?.contract)
        .map(name => [name, clone(agent.capabilities[name].scope)]));
      const transportHealth = probe.health?.transportHealth;
      const dispatchableProfiles = probe.health?.dispatchableProfiles;
      return {
        agentId: agent.id,
        runtimeAvailable: Boolean(runtime) && available,
        ...(probe.health?.textRoute ? { textRoute: {
          transport: probe.health.textRoute.transport, available: probe.health.textRoute.available === true, reason: probe.health.textRoute.reason || null,
        } } : {}),
        ...(transportHealth ? { transportHealth: Object.fromEntries(Object.entries(transportHealth).map(([name, state]) =>
          [name, { available: state.available === true, reason: state.reason || null }])) } : {}),
        runtimeHealth: safeRuntimeState((transportHealth && (probe.health.runtimeHealth ?? probe.health.details?.runtimeHealth)) || runtimeState?.runtimeHealth),
        runtimeProbe: { checkedAt: probe.checkedAt, status: available ? "AVAILABLE" : "UNAVAILABLE", reason: available ? null : probe.reason || null, identity: safeIdentity(identity) },
        runtimeQueue: runtimeState ? { activeCount: runtimeState.activeCount, maxConcurrency: runtimeState.maxConcurrency, queued: runtimeState.queued } : null,
        registryVerifiedCapabilities,
        dispatchableCapabilities,
        ...(Object.keys(contractScopes).length ? { contractScopes } : {}),
        verifiedCapabilities,
        ineligibleCapabilities: checks.filter(check => !check.eligible).map(({ capability, status }) => ({ capability, status })),
        availableProfiles: Object.values(this.capabilityRegistry.profiles).filter(profile => dispatchableCapabilities.length
          && (!dispatchableProfiles || dispatchableProfiles.includes(profile.id))
          && profile.requires.every(capability => dispatchableCapabilities.includes(capability))).map(profile => profile.id),
      };
    })) };
  }

  validatePlan(input, plan) {
    const context = this.caller(input); assertCoordinator(context); assertTopLevel(input);
    const validation = this.planHost.validatePlan(plan);
    return { ...validation, plannedBy: coordinatorIdentity(context), planningUsage: null };
  }

  submitPlan(input, plan) {
    const context = this.caller(input); assertCoordinator(context); assertTopLevel(input);
    const response = this.planHost.submitPlan(plan);
    return { ...response, plannedBy: coordinatorIdentity(context), planningUsage: null };
  }

  async runPlan(input, plan, { waitForCompletion = true } = {}) {
    const context = this.caller(input); assertCoordinator(context); assertTopLevel(input);
    const created = this.planHost.runPlan(plan);
    if (created.status !== "READY_FOR_SCHEDULER") return { ...created, plannedBy: coordinatorIdentity(context), planningUsage: null };
    this.planHost.setRunAttribution(created.runId, { createdBy: coordinatorIdentity(context), parentRunId: null, planningUsage: null });
    const execution = this.planHost.executeRun(created.runId);
    if (waitForCompletion === false) {
      void execution.catch(() => {});
      return this.#publicRun(this.planHost.getRun(created.runId));
    }
    const completed = await execution;
    return this.#publicRun(completed);
  }

  getRun(input, runId) { this.caller(input); return this.#publicRun(this.planHost.getRun(runId)); }
  cancelRun(input, runId) { const context = this.caller(input); assertCoordinator(context); return Promise.resolve(this.planHost.cancelRun(runId)); }

  getTaskResult(input, runId, taskId) {
    this.caller(input); const run = this.planHost.getRun(runId); const task = run?.executionResult?.tasks?.find((entry) => entry.taskId === taskId);
    return task ? this.#publicTaskResult(run, task) : null;
  }

  getArtifacts(input, runId) {
    this.caller(input); const tasks = this.planHost.getRun(runId)?.executionResult?.tasks || [];
    return tasks.flatMap((task) => (task.artifacts || []).map((artifact) => ({ taskId: task.taskId, artifact })));
  }

  getEvents(input, runId) { this.caller(input); return this.#publicEvents(this.planHost.getRun(runId)); }

  #publicEvents(run) {
    const trace = run?.executionResult?.trace || (run?.status === "RUNNING" && this.planHost.executionBridge?.getStatus?.(run.runId)?.trace) || [];
    return trace.map((event, index) => ({ sequence: event.sequence || index + 1, timestamp: event.at, event: ({ task_start: "task_started", task_complete: "task_completed", error: "task_failed" })[event.type] || event.type, taskId: event.taskTitle || event.task || null }));
  }

  #publicTaskResult(run, task) {
    const planned = run?.resolvedPlan?.tasks?.find((item) => item.taskId === task.taskId);
    const role = planned?.role || null;
    const testExecution = testReceiptForTask(planned, task);
    const repoAnalysis = analysisReceiptForTask(planned,task);
    const error = task.error && typeof task.error === "object"
      ? { code: task.error.code || null, message: task.error.message || String(task.error), ...(task.error.reason ? { reason: task.error.reason } : {}) }
      : (task.error ? { code: null, message: String(task.error) } : null);
    return {
      taskId: task.taskId,
      agentId: task.agentId,
      owner: task.agentId,
      role,
      status: task.status,
      output: task.output || "",
      ...(testExecution ? { testExecution } : {}),
      ...(repoAnalysis ? { repoAnalysis } : {}),
      artifacts: clone(task.artifacts || []),
      usage: clone(task.usage || null),
      durationMs: task.durationMs ?? null,
      ...(task.metadata?.transport ? { transport: task.metadata.transport } : {}),
      ...(task.metadata?.observedRuntime ? { observedRuntime: clone(task.metadata.observedRuntime) } : {}),
      error,
      schedulerStatus: task.schedulerStatus || null,
    };
  }

  #publicRun(run) {
    if (!run) return null;
    const execution = run.executionResult;
    return {
      runId: run.runId, planId: run.resolvedPlan?.planId || execution?.planId || null, status: run.status,
      coordinator: run.createdBy || null, parentRunId: run.parentRunId ?? null, planningUsage: run.planningUsage ?? null,
      executionUsage: execution?.totalUsage ?? null, createdAt: run.createdAt || null, startedAt: run.startedAt || execution?.startedAt || null, finishedAt: run.finishedAt || execution?.finishedAt || null,
      ...(execution?.error ? { error: { code: execution.error.code, message: execution.error.message } } : {}),
      tasks: (execution?.tasks || []).map((task) => ({ taskId: task.taskId, owner: task.agentId, role: run.resolvedPlan?.tasks?.find((item) => item.taskId === task.taskId)?.role || null, status: task.status, startedAt: null, finishedAt: null, usage: task.usage, durationMs: task.durationMs })),
      events: this.#publicEvents(run),
    };
  }
}

module.exports = { ExternalCoordinatorGateway, assertCoordinator, assertTopLevel, coordinatorIdentity };
