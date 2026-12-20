"use strict";

const { CodexProcessAdapter } = require("./adapter.js");
const { installRepoAnalysis } = require("./repo-analysis.js");
const { installSessionRoute } = require("./session-route.js");
const { installAnalysisReceiver } = require("../../../execution/host-analysis-dispatch");
const { defineAgentIntegration, registerAgentIntegration } = require("../integration-contract.js");
const { codexManifest } = require("./manifest.js");
const { createCodexQualifications } = require("./qualification.js");

const codexIntegration = defineAgentIntegration({
  manifest: codexManifest,
  configurationKey: "codex",
  adapterFactory: (options) => {
    if (options.adapter) return options.adapter;
    const adapter = new CodexProcessAdapter(options);
    installRepoAnalysis(adapter);
    installSessionRoute(adapter, options);
    installAnalysisReceiver(adapter);
    adapter.supportsBoundedReview = true;
    return adapter;
  },
  qualificationFactory: createCodexQualifications,
});

function registerCodex(runtimeRegistry, options = {}) { return registerAgentIntegration(runtimeRegistry, codexIntegration, options); }

module.exports = { CodexProcessAdapter, codexIntegration, codexManifest, createCodexQualifications, registerCodex };
