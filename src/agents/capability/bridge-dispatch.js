"use strict";

const { evaluateAgentEligibility } = require("./eligibility.js");
const { evaluateCapability } = require("./status.js");
const { CapabilityGate } = require("./capability-gate.js");

// Only RuntimeRegistry supplies this marker on a Host-admitted invocation.
// Plan JSON and Worker metadata cannot set a symbol.
const HOST_BRIDGE_DISPATCH = Symbol("Host bridge dispatch");

function taskOperations(task, profile) {
  return [...new Set([...(task.requires || task.requirements || []), ...(profile?.requires || []), ...(task.role === "reviewer" ? ["review"] : [])])];
}

async function scopedRequirementsAllowed(registry, agentId, requirements, identity, context) {
  const taskContext = context.taskContext;
  if (!context[HOST_BRIDGE_DISPATCH]) {
    const decision = await new CapabilityGate(registry).checkTask({ agentId, requirements, runtimeIdentity: identity, taskContext });
    return decision.allowed;
  }
  const agent = registry.agents[agentId];
  return Boolean(agent && !taskContext?.policyDenied && requirements.every(capability =>
    !taskContext?.forbiddenCapabilities?.includes(capability) && evaluateCapability(agent.capabilities[capability], capability, null).eligible));
}

// Registry approvals are the Host's grants. An installed bridge can exercise
// those grants across releases. Historical qualification bindings stay intact.
class BridgeDispatchPolicy {
  constructor(registry, runtimes) {
    this.registry = registry;
    this.runtimes = runtimes;
  }

  evaluate(agent, task) {
    const profile = this.registry.profiles[task.executionProfile];
    const requires = taskOperations(task, profile);
    const result = evaluateAgentEligibility(agent, { ...task, requires }, this.registry, null);
    const runtime = this.runtimes.resolve(agent.id);
    if (!runtime) result.missing.push("runtime:UNKNOWN_RUNTIME");
    if (task.analysisContract && runtime?.adapter.supportsAnalysisContract !== true) result.missing.push("runtime:ANALYSIS_CONTRACT_UNSUPPORTED");
    if (!task.analysisContract && requires.includes("repo_analysis") && runtime?.adapter.supportsAnalysisContract === true) result.missing.push("runtime:ANALYSIS_CONTRACT_REQUIRED");
    if (task.sessionContract && runtime?.adapter.supportsSessionContract !== true) result.missing.push("runtime:SESSION_CONTRACT_UNSUPPORTED");
    if (!task.sessionContract && requires.includes("persistent_session") && agent.capabilities.persistent_session?.scope?.contract === "sessionContract")
      result.missing.push("runtime:SESSION_CONTRACT_REQUIRED");
    if (task.testContract && runtime?.adapter.supportsTestContract !== true) result.missing.push("runtime:TEST_CONTRACT_UNSUPPORTED");
    if (!task.testContract && requires.includes("test_execution") && runtime?.adapter.supportsTestContract === true) {
      result.missing.push("runtime:TEST_CONTRACT_REQUIRED");
    }
    if (task.workerContract && profile?.permissions?.filesystem !== "workspace-write") result.missing.push("workspace:WRITE_PROFILE_REQUIRED");
    if (task.taskContext?.policyDenied) result.missing.push("policy:TASK_POLICY_DENIED");
    const forbidden = task.taskContext?.forbiddenCapabilities || [];
    for (const name of requires) {
      if (forbidden.includes(name)) result.missing.push(`${name}:TASK_POLICY_DENIED`);
    }
    return { ...result, eligible: result.missing.length === 0 };
  }

  preflightResolvedPlan(prepared) {
    const tasks = prepared.tasks.map(task => {
      const agent = this.registry.agents[task.agentId];
      const check = agent ? this.evaluate(agent, { ...task, requires: task.requirements })
        : { eligible: false, missing: ["runtime:UNKNOWN_RUNTIME"] };
      return { taskId: task.taskId, agentId: task.agentId,
        decision: { allowed: check.eligible, status: check.eligible ? "AUTHORIZED" : "POLICY_DENIED", reasons: check.missing } };
    });
    return { mode: "BRIDGE_DIRECT", allowed: tasks.every(task => task.decision.allowed), tasks };
  }
}

module.exports = { BridgeDispatchPolicy, HOST_BRIDGE_DISPATCH, scopedRequirementsAllowed, taskOperations };
