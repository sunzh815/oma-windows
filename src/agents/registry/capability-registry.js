"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { assertKnownCapability } = require("../capability/catalog.js");
const { CapabilityStatus, normalizeCapabilityStatus } = require("../capability/status.js");
const scopedContracts = Object.freeze({ test_execution: "testContract", tool_free_review: "reviewPackage" });

function clone(value) { return JSON.parse(JSON.stringify(value)); }

function validateRuntimeBinding(binding) {
  if (binding === undefined || binding === null) return null;
  if (!binding || typeof binding !== "object" || Array.isArray(binding)) throw new TypeError("Capability binding must be an object");
  for (const field of ["runtimeVersion", "runtimeFingerprint", "platform", "commandTool"]) {
    if (typeof binding[field] !== "string" || !binding[field].trim()) throw new TypeError(`Capability binding.${field} must be a non-empty string`);
  }
  return binding;
}

function validateCapability(name, capability) {
  assertKnownCapability(name);
  if (!capability || typeof capability !== "object") throw new TypeError(`Capability ${name} must be an object`);
  normalizeCapabilityStatus(capability.status);
  for (const field of ["evidence", "notes"]) if (!Array.isArray(capability[field])) throw new TypeError(`Capability ${name}.${field} must be an array`);
  validateRuntimeBinding(capability.binding);
  if (capability.contractGrant !== undefined) {
    const grant = capability.contractGrant;
    if (capability.status === CapabilityStatus.VERIFIED || !grant || grant.contractGrant !== undefined
      || (grant.status === CapabilityStatus.VERIFIED && capability.status !== CapabilityStatus.NOT_VERIFIED)
      || !Object.hasOwn(scopedContracts, name) || grant.scope?.contract !== scopedContracts[name] || !grant.binding
      || !grant.evidence?.length || !grant.approvalAuthority?.receipt) {
      throw new TypeError(`Invalid bounded grant for ${name}`);
    }
    validateCapability(name, grant);
  }
  for (const field of ["qualifiedAt", "evidenceId"]) {
    if (capability[field] !== undefined && capability[field] !== null && (typeof capability[field] !== "string" || !capability[field].trim())) throw new TypeError(`Capability ${name}.${field} must be a non-empty string when present`);
  }
}

function validateRegistry(registry) {
  if (!registry || typeof registry !== "object" || !registry.agents || typeof registry.agents !== "object") throw new TypeError("Registry must contain agents");
  for (const [id, agent] of Object.entries(registry.agents)) {
    if (!agent || agent.id !== id) throw new TypeError(`Agent id mismatch for ${id}`);
    if (!agent.runtime || typeof agent.runtime.adapter !== "string" || typeof agent.runtime.transport !== "string") throw new TypeError(`Agent ${id} is missing runtime identity`);
    if (!agent.capabilities || typeof agent.capabilities !== "object") throw new TypeError(`Agent ${id} is missing capabilities`);
    if (!Array.isArray(agent.roles) || !Number.isFinite(agent.priority)) throw new TypeError(`Agent ${id} has invalid role/priority data`);
    for (const [name, capability] of Object.entries(agent.capabilities)) validateCapability(name, capability);
  }
  if (!registry.profiles || typeof registry.profiles !== "object") throw new TypeError("Registry must contain profiles");
  return registry;
}

function loadRegistry(filePath) {
  const registry = JSON.parse(fs.readFileSync(filePath, "utf8"));
  return validateRegistry(registry);
}

function saveRegistry(filePath, registry) {
  validateRegistry(registry);
  // A runtime view is suitable for dispatch only. Serializing it could turn a
  // scoped approval into an ordinary VERIFIED grant for a legacy client.
  for (const agent of Object.values(registry.agents)) {
    for (const [name, contract] of Object.entries(scopedContracts)) {
      const record = agent.capabilities[name];
      if (record?.scope?.contract === contract && record.status === CapabilityStatus.VERIFIED) {
        throw new TypeError(`Store the approved ${contract} under contractGrant`);
      }
    }
  }
  const destination = path.resolve(filePath);
  const temporary = `${destination}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(registry, null, 2)}\n`, "utf8");
  fs.renameSync(temporary, destination);
}

function createUpgradeProposal(registry, result) {
  if (!result || result.status !== "PASS") return null;
  const agent = registry.agents?.[result.agentId];
  if (!agent?.capabilities?.[result.capability]) throw new TypeError("Qualification references an unregistered capability");
  return {
    agentId: result.agentId,
    capability: result.capability,
    runtimeVersion: result.runtimeVersion,
    fromStatus: agent.capabilities[result.capability].status,
    toStatus: CapabilityStatus.VERIFIED,
    qualificationId: result.qualificationId,
    evidence: result.evidence,
    notes: result.notes,
    ...(result.runtimeBinding ? { runtimeBinding: result.runtimeBinding } : {}),
    ...(result.evidenceId ? { evidenceId: result.evidenceId } : {}),
  };
}

function applyUpgradeProposal(registry, proposal, approved) {
  if (approved !== true) throw new Error("Explicit approval is required to activate a capability upgrade");
  const next = clone(registry);
  const record = next.agents?.[proposal.agentId]?.capabilities?.[proposal.capability];
  if (!record) throw new TypeError("Upgrade proposal references an unregistered capability");
  record.status = CapabilityStatus.VERIFIED;
  record.verifiedVersion = proposal.runtimeVersion;
  record.verifiedAt = new Date().toISOString();
  record.qualifiedAt = record.verifiedAt;
  record.qualifier = proposal.qualificationId;
  record.evidenceId = proposal.evidenceId || proposal.qualificationId;
  record.evidence = [...proposal.evidence];
  record.notes = [...proposal.notes];
  if (proposal.runtimeBinding !== undefined) {
    validateRuntimeBinding(proposal.runtimeBinding);
    record.binding = clone(proposal.runtimeBinding);
  }
  return validateRegistry(next);
}

function downgradeCapability(registry, { agentId, capability, status = CapabilityStatus.FAILED, evidence = [], notes = [] }) {
  const next = clone(registry);
  const record = next.agents?.[agentId]?.capabilities?.[capability];
  if (!record) throw new TypeError("Downgrade references an unregistered capability");
  record.status = normalizeCapabilityStatus(status);
  if (record.contractGrant) {
    // Withdraw the scoped grant as well, including a reset to NOT_VERIFIED.
    record.contractGrant.status = record.status;
  }
  record.evidence = [...evidence];
  record.notes = [...notes];
  return validateRegistry(next);
}

module.exports = { applyUpgradeProposal, createUpgradeProposal, downgradeCapability, loadRegistry, saveRegistry, validateRegistry, validateRuntimeBinding };
