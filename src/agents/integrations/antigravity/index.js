"use strict";

const { AgyRuntimeJobManager } = require("./runtime-job-manager.js");
const { defineAgentIntegration, registerAgentIntegration } = require("../integration-contract.js");
const { antigravityManifest } = require("./manifest.js");
const { createAntigravityQualifications } = require("./qualification.js");
const { createAntigravityAdapter } = require("./text-route.js");

const antigravityIntegration = defineAgentIntegration({
  manifest: antigravityManifest,
  configurationKey: "antigravity",
  adapterFactory: createAntigravityAdapter,
  reviewJobManagerFactory: (options) => new AgyRuntimeJobManager(options),
  qualificationFactory: createAntigravityQualifications,
});

function registerAntigravity(runtimeRegistry, options = {}) {
  return registerAgentIntegration(runtimeRegistry, antigravityIntegration, options);
}

module.exports = { AgyRuntimeJobManager, antigravityIntegration, antigravityManifest, createAntigravityQualifications, registerAntigravity };
