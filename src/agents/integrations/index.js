"use strict";

const antigravity = require("./antigravity/host-integration.js");
const codex = require("./codex/index.js");
const deepSeekHarness = require("./deepseek-harness/index.js");
const { assertUniqueIntegrationIds, registerAgentIntegration } = require("./integration-contract.js");

const integrationList = Object.freeze([antigravity.antigravityIntegration, codex.codexIntegration, deepSeekHarness.deepSeekHarnessIntegration]);
const integrations = Object.freeze(Object.fromEntries(integrationList.map((integration) => [integration.manifest.agentId, integration])));

function registerIntegrations(runtimeRegistry, requested = integrationList, config = {}) {
  assertUniqueIntegrationIds(requested);
  for (const integration of requested) {
    const options = config[integration.configurationKey] || config[integration.manifest.agentId] || {};
    if (options.enabled !== false) registerAgentIntegration(runtimeRegistry, integration, options);
  }
  return runtimeRegistry;
}

function loadAgentIntegrations(runtimeRegistry, config = {}) { return registerIntegrations(runtimeRegistry, integrationList, config); }

module.exports = { integrationList, integrations, loadAgentIntegrations, registerIntegrations };
