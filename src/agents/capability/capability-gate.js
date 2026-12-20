"use strict";

const { CapabilityStatus, normalizeCapabilityStatus } = require("./status.js");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const GateStatus = Object.freeze({
  VERIFIED: "VERIFIED",
  NOT_VERIFIED: "NOT_VERIFIED",
  QUALIFICATION_STALE: "QUALIFICATION_STALE",
  UNAVAILABLE: "UNAVAILABLE",
  POLICY_DENIED: "POLICY_DENIED",
});

function clone(value) { return JSON.parse(JSON.stringify(value)); }
function nonEmpty(value) { return typeof value === "string" && value.trim().length > 0; }

function runtimeIdentityFromHealth(health) {
  const runtime = health?.runtime || health?.acp?.runtime || null;
  if (!runtime || typeof runtime !== "object") return null;
  return {
    agentId: runtime.agentId,
    runtimeVersion: runtime.version ?? runtime.runtimeVersion,
    runtimeFingerprint: runtime.fingerprint ?? runtime.runtimeFingerprint,
    platform: runtime.platform,
    commandTool: runtime.commandTool,
    bindingStatus: runtime.bindingStatus,
  };
}

function createRuntimeIdentityProvider(runtimeRegistry) {
  if (!runtimeRegistry || typeof runtimeRegistry.checkHealth !== "function") throw new TypeError("A runtime registry with checkHealth() is required");
  return async (agentId) => {
    const probe = await runtimeRegistry.checkHealth(agentId);
    if (!probe.available) {
      const error = new Error(`Runtime unavailable for ${agentId}`);
      error.code = probe.reason?.code || "RUNTIME_UNAVAILABLE";
      error.reason = probe.reason?.reason || null;
      throw error;
    }
    const identity = runtimeIdentityFromHealth(probe.health);
    if (!identity) {
      const error = new Error(`Runtime identity unavailable for ${agentId}`);
      error.code = "RUNTIME_IDENTITY_UNAVAILABLE";
      throw error;
    }
    return identity;
  };
}

function bindingMismatch(binding, runtimeIdentity) {
  if (!runtimeIdentity || typeof runtimeIdentity !== "object") return ["RUNTIME_IDENTITY_UNAVAILABLE"];
  const actual = {
    runtimeVersion: runtimeIdentity.runtimeVersion ?? runtimeIdentity.version,
    runtimeFingerprint: runtimeIdentity.runtimeFingerprint ?? runtimeIdentity.fingerprint,
    platform: runtimeIdentity.platform,
    commandTool: runtimeIdentity.commandTool,
  };
  const mismatches = Object.entries(binding).flatMap(([field, expected]) => actual[field] === expected ? [] : [`${field}:expected=${expected},actual=${actual[field] ?? "missing"}`]);
  if (runtimeIdentity.bindingStatus && runtimeIdentity.bindingStatus !== "VALID") mismatches.push(`bindingStatus:${runtimeIdentity.bindingStatus}`);
  return mismatches;
}

function implementationMismatch(binding, projectRoot) {
  if (binding === undefined) return [];
  if (!binding || typeof binding !== "object" || Array.isArray(binding) || !Object.keys(binding).length) return ["IMPLEMENTATION_BINDING_INVALID"];
  // Existing scoped adapters own their structured identity/scope/hashes contract
  // (which also covers native binaries and configuration outside this project).
  // This generic check handles the flat Host source binding, not that contract.
  if (binding.identity && binding.scope && binding.hashes && typeof binding.hashes === "object" && !Array.isArray(binding.hashes)) return [];
  const root = fs.realpathSync(projectRoot);
  const mismatches = [];
  for (const [relative, expected] of Object.entries(binding)) {
    if (!/^(src|scripts)\/[A-Za-z0-9_./-]+\.(js|cjs|mjs|ts|ps1|py)$/.test(relative) || relative.split('/').includes('..') || !/^sha256:[a-f0-9]{64}$/.test(expected)) {
      mismatches.push("IMPLEMENTATION_BINDING_INVALID"); continue;
    }
    try {
      const file = fs.realpathSync(path.resolve(root, relative));
      if (!file.startsWith(root + path.sep) || !fs.statSync(file).isFile() || fs.statSync(file).size > 2 * 1024 * 1024) throw new Error("Invalid implementation path");
      const actual = `sha256:${crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')}`;
      if (actual !== expected) mismatches.push(`IMPLEMENTATION_CHANGED:${relative}`);
    } catch { mismatches.push(`IMPLEMENTATION_UNAVAILABLE:${relative}`); }
  }
  return mismatches;
}

class CapabilityGate {
  constructor(registry, { runtimeIdentityProvider = null, implementationRoot = path.resolve(__dirname, "../../..") } = {}) {
    if (!registry?.agents || typeof registry.agents !== "object") throw new TypeError("A validated capability registry is required");
    if (runtimeIdentityProvider !== null && typeof runtimeIdentityProvider !== "function") throw new TypeError("runtimeIdentityProvider must be a function when provided");
    this.registry = registry;
    this.runtimeIdentityProvider = runtimeIdentityProvider;
    this.implementationRoot = implementationRoot;
  }

  checkCapability({ agentId, capability, runtimeIdentity = null, taskContext = {} }) {
    const agent = this.registry.agents[agentId];
    const record = agent?.capabilities?.[capability];
    if (!agent || !record) return { agentId, capability, status: GateStatus.NOT_VERIFIED, reason: "MISSING_CAPABILITY", eligible: false };
    if (taskContext?.policyDenied === true || Array.isArray(taskContext?.forbiddenCapabilities) && taskContext.forbiddenCapabilities.includes(capability)) {
      return { agentId, capability, status: GateStatus.POLICY_DENIED, reason: "TASK_POLICY_DENIED", eligible: false };
    }
    const status = normalizeCapabilityStatus(record.status);
    if (status !== CapabilityStatus.VERIFIED) return { agentId, capability, status: GateStatus.NOT_VERIFIED, reason: status, eligible: false };
    const changedImplementation = implementationMismatch(record.implementationBinding, this.implementationRoot);
    if (changedImplementation.length) return { agentId, capability, status: GateStatus.QUALIFICATION_STALE, reason: changedImplementation.join(';'), eligible: false };
    // Legacy records still bind to their approved version. They must not bypass
    // live preflight merely because the newer fingerprint binding is absent.
    const binding = record.binding || (record.verifiedVersion ? { runtimeVersion: record.verifiedVersion } : null);
    if (binding) {
      const mismatch = bindingMismatch(binding, runtimeIdentity);
      if (mismatch[0] === "RUNTIME_IDENTITY_UNAVAILABLE") return { agentId, capability, status: GateStatus.UNAVAILABLE, reason: mismatch[0], eligible: false, binding: clone(binding) };
      if (mismatch.length) return { agentId, capability, status: GateStatus.QUALIFICATION_STALE, reason: mismatch.join(";"), eligible: false, binding: clone(binding) };
    }
    return { agentId, capability, status: GateStatus.VERIFIED, reason: null, eligible: true, ...(record.binding ? { binding: clone(record.binding) } : {}) };
  }

  async checkTask({ agentId, requirements, taskContext = {}, runtimeIdentity = undefined }) {
    if (!Array.isArray(requirements)) throw new TypeError("requirements must be an array");
    let identity = runtimeIdentity;
    if (identity === undefined && this.runtimeIdentityProvider) {
      try { identity = await this.runtimeIdentityProvider(agentId); }
      catch (cause) {
        const reason = cause?.code || "RUNTIME_UNAVAILABLE";
        const checks = requirements.map((capability) => ({ agentId, capability, status: GateStatus.UNAVAILABLE, reason, eligible: false }));
        return { agentId, allowed: false, status: GateStatus.UNAVAILABLE, runtimeIdentity: null, checks };
      }
    }
    const checks = requirements.map((capability) => this.checkCapability({ agentId, capability, runtimeIdentity: identity, taskContext }));
    const allowed = checks.every((check) => check.status === GateStatus.VERIFIED);
    const deniedStatus = checks.some((check) => check.status === GateStatus.UNAVAILABLE) ? GateStatus.UNAVAILABLE
      : checks.some((check) => check.status === GateStatus.QUALIFICATION_STALE) ? GateStatus.QUALIFICATION_STALE : GateStatus.POLICY_DENIED;
    return {
      agentId,
      allowed,
      status: allowed ? GateStatus.VERIFIED : deniedStatus,
      runtimeIdentity: identity === undefined ? null : identity,
      checks,
    };
  }

  async preflightResolvedPlan(preparedPlan) {
    if (!preparedPlan?.tasks || !Array.isArray(preparedPlan.tasks)) throw new TypeError("A prepared plan is required");
    const tasks = await Promise.all(preparedPlan.tasks.map(async (task) => ({
      taskId: task.taskId,
      agentId: task.agentId,
      decision: await this.checkTask({ agentId: task.agentId, requirements: task.requirements || [], taskContext: task.taskContext || {} }),
    })));
    const allowed = tasks.every((task) => task.decision.allowed);
    const deniedStatus = tasks.some((task) => task.decision.status === GateStatus.UNAVAILABLE) ? GateStatus.UNAVAILABLE
      : tasks.some((task) => task.decision.status === GateStatus.QUALIFICATION_STALE) ? GateStatus.QUALIFICATION_STALE : GateStatus.POLICY_DENIED;
    return { allowed, status: allowed ? GateStatus.VERIFIED : deniedStatus, tasks };
  }
}

module.exports = { CapabilityGate, GateStatus, bindingMismatch, createRuntimeIdentityProvider, runtimeIdentityFromHealth, implementationMismatch };
