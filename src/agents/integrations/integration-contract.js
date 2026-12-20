"use strict";

const { CAPABILITY_CATALOG, assertKnownCapability } = require("../capability/catalog.js");
const { VALID_ROLES } = require("../profiles/execution-profiles.js");
const { defineQualification } = require("../qualification/qualification-contract.js");

function freeze(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const nested of Object.values(value)) freeze(nested);
  return Object.freeze(value);
}

function assertString(value, field) {
  if (typeof value !== "string" || !value.trim()) throw new TypeError(`${field} must be a non-empty string`);
}

function assertUnique(values, field) {
  if (new Set(values).size !== values.length) throw new TypeError(`${field} must not contain duplicates`);
}

function validateIntegrationManifest(manifest) {
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) throw new TypeError("Integration manifest is required");
  assertString(manifest.agentId, "manifest.agentId");
  if (!/^[a-z][a-z0-9_]*$/.test(manifest.agentId)) throw new TypeError("manifest.agentId must be lowercase snake_case");
  assertString(manifest.displayName, "manifest.displayName");
  assertString(manifest.integrationVersion, "manifest.integrationVersion");
  assertString(manifest.runtime?.type, "manifest.runtime.type");
  assertString(manifest.runtime?.adapterId, "manifest.runtime.adapterId");
  if (!Array.isArray(manifest.roles) || manifest.roles.length === 0) throw new TypeError("manifest.roles must be a non-empty array");
  assertUnique(manifest.roles, "manifest.roles");
  for (const role of manifest.roles) if (!VALID_ROLES.has(role)) throw new TypeError(`manifest.roles contains invalid role: ${role}`);
  if (!Array.isArray(manifest.declaredCapabilities)) throw new TypeError("manifest.declaredCapabilities must be an array");
  assertUnique(manifest.declaredCapabilities, "manifest.declaredCapabilities");
  for (const capability of manifest.declaredCapabilities) assertKnownCapability(capability);
  assertString(manifest.qualificationProfile, "manifest.qualificationProfile");
  if (!manifest.modes || typeof manifest.modes !== "object" || typeof manifest.modes.worker !== "boolean" || typeof manifest.modes.coordinator !== "boolean") throw new TypeError("manifest.modes.worker and manifest.modes.coordinator must be booleans");
  if (!manifest.modes.worker && !manifest.modes.coordinator) throw new TypeError("manifest must enable at least one mode");
  if (!Number.isInteger(manifest.defaultConcurrency) || manifest.defaultConcurrency < 1) throw new TypeError("manifest.defaultConcurrency must be a positive integer");
  return freeze(manifest);
}

function defineAgentIntegration(definition) {
  if (!definition || typeof definition !== "object") throw new TypeError("Agent integration definition is required");
  const manifest = validateIntegrationManifest(definition.manifest);
  if (manifest.modes.worker && typeof definition.adapterFactory !== "function") throw new TypeError("Worker integration requires adapterFactory");
  if (definition.qualificationFactory !== undefined && typeof definition.qualificationFactory !== "function") throw new TypeError("qualificationFactory must be a function");
  if (definition.healthProbe !== undefined && typeof definition.healthProbe !== "function") throw new TypeError("healthProbe must be a function");
  return freeze({ manifest, adapterFactory: definition.adapterFactory, qualificationFactory: definition.qualificationFactory || (() => []), healthProbe: definition.healthProbe || (async (adapter) => (typeof adapter?.healthCheck === "function" ? adapter.healthCheck() : { ok: true })), configurationKey: definition.configurationKey || manifest.agentId });
}

function registerAgentIntegration(runtimeRegistry, integration, options = {}) {
  if (!runtimeRegistry || typeof runtimeRegistry.register !== "function" || typeof runtimeRegistry.resolve !== "function") throw new TypeError("A runtime registry is required");
  if (!integration?.manifest) throw new TypeError("A defined agent integration is required");
  const manifest = validateIntegrationManifest(integration.manifest);
  if (!manifest.modes.worker || runtimeRegistry.resolve(manifest.agentId)) return runtimeRegistry;
  const adapter = integration.adapterFactory(options);
  return runtimeRegistry.register({ agentId: manifest.agentId, adapter, maxConcurrency: options.maxConcurrency || manifest.defaultConcurrency, defaults: options.defaults || {} });
}

function createQualificationProfile(manifest, probes, runners = {}) {
  const validated = validateIntegrationManifest(manifest);
  if (!Array.isArray(probes) || probes.length === 0) throw new TypeError("Qualification probes are required");
  return Object.freeze(probes.map((probe) => {
    assertString(probe?.id, "Qualification probe id");
    assertString(probe?.capability, "Qualification probe capability");
    assertKnownCapability(probe.capability);
    assertString(probe?.riskLevel, "Qualification probe riskLevel");
    return defineQualification({
      id: probe.qualificationId || `${validated.agentId}-${probe.id}-v1`,
      agentId: validated.agentId,
      capability: probe.capability,
      riskLevel: probe.riskLevel,
      supportedAgents: [validated.agentId],
      prerequisites: [...(probe.prerequisites || [])],
      run: runners[probe.id] || (async () => ({ status: "SKIP", notes: ["No qualification runner was supplied"] })),
      passCriteria: probe.passCriteria || ((output) => output?.status === "PASS"),
    });
  }));
}

function assertUniqueIntegrationIds(integrations) {
  if (!Array.isArray(integrations)) throw new TypeError("integrations must be an array");
  const ids = integrations.map((integration) => validateIntegrationManifest(integration?.manifest).agentId);
  assertUnique(ids, "integration agentIds");
  return integrations;
}

module.exports = { CAPABILITY_CATALOG, assertUniqueIntegrationIds, createQualificationProfile, defineAgentIntegration, registerAgentIntegration, validateIntegrationManifest };
