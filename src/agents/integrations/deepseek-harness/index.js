"use strict";

const { DeepSeekHarnessWorkerAdapter } = require("./adapter.js");
const { deepSeekHarnessManifest, validateIntegrationManifest } = require("./manifest.js");
const { createDeepSeekHarnessQualifications } = require("./qualification.js");
const { defineAgentIntegration, registerAgentIntegration } = require("../integration-contract.js");

const deepSeekHarnessIntegration = defineAgentIntegration({
  manifest: deepSeekHarnessManifest,
  configurationKey: "deepseekHarness",
  adapterFactory: (options) => options.adapter || new DeepSeekHarnessWorkerAdapter(options),
  qualificationFactory: createDeepSeekHarnessQualifications,
});

function registerDeepSeekHarness(runtimeRegistry, options = {}) {
  validateIntegrationManifest(deepSeekHarnessManifest);
  return registerAgentIntegration(runtimeRegistry, deepSeekHarnessIntegration, options);
}

module.exports = { DeepSeekHarnessWorkerAdapter, createDeepSeekHarnessQualifications, deepSeekHarnessIntegration, deepSeekHarnessManifest, registerDeepSeekHarness };
