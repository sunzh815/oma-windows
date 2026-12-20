"use strict";

const { createUpgradeProposal } = require("../registry/capability-registry.js");
const { evaluateCapability } = require("../capability/status.js");

const QualificationResultStatus = Object.freeze({ PASS: "PASS", FAIL: "FAIL", SKIP: "SKIP", ERROR: "ERROR" });

function defineQualification(definition) {
  for (const field of ["id", "capability", "riskLevel"]) if (typeof definition?.[field] !== "string" || !definition[field]) throw new TypeError(`Qualification ${field} is required`);
  if (!Array.isArray(definition.supportedAgents) || !Array.isArray(definition.prerequisites) || typeof definition.run !== "function" || typeof definition.passCriteria !== "function") throw new TypeError("Qualification requires supportedAgents, prerequisites, run, and passCriteria");
  return Object.freeze({ ...definition, prerequisites: [...definition.prerequisites] });
}

async function runQualification(definition, context) {
  const startedAt = new Date();
  const agent = context.registry.agents?.[context.agentId];
  const base = { agentId: context.agentId, runtimeVersion: context.runtimeVersion, qualificationId: definition.id, capability: definition.capability, startedAt: startedAt.toISOString(), risk: definition.riskLevel, evidence: [], notes: [] };
  if (!agent || !definition.supportedAgents.includes(context.agentId)) return finish(base, QualificationResultStatus.SKIP, startedAt, ["UNSUPPORTED_AGENT"]);
  const missing = definition.prerequisites.filter((capability) => !evaluateCapability(agent.capabilities[capability], capability, context.runtimeVersion).eligible);
  if (missing.length) return finish(base, QualificationResultStatus.SKIP, startedAt, [`SKIPPED_PREREQUISITE:${missing.join(",")}`]);
  try {
    const output = await definition.run(context);
    const passed = await definition.passCriteria(output, context);
    const result = finish({ ...base, evidence: Array.isArray(output?.evidence) ? output.evidence : [], notes: Array.isArray(output?.notes) ? output.notes : [] }, passed ? QualificationResultStatus.PASS : QualificationResultStatus.FAIL, startedAt);
    return { ...result, upgradeProposal: passed ? createUpgradeProposal(context.registry, result) : null };
  } catch (error) {
    return finish(base, QualificationResultStatus.ERROR, startedAt, [String(error.message || error)]);
  }
}

function finish(base, status, startedAt, notes = base.notes) {
  return { ...base, status, notes, durationMs: Date.now() - startedAt.getTime() };
}

module.exports = { QualificationResultStatus, defineQualification, runQualification };
