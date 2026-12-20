"use strict";

const deepSeekHarnessManifest = Object.freeze({
  agentId: "deepseek_harness",
  displayName: "DeepSeek Harness",
  integrationVersion: "0.1.0",
  runtime: Object.freeze({
    type: "bridge",
    adapterId: "deepseek-harness-worker",
    versionDiscovery: "bridge health.acp.runtime.version (controlled runtime binding)",
    healthCheck: "bridge health",
  }),
  roles: ["owner", "reviewer", "researcher"],
  declaredCapabilities: ["transport", "structured_response", "reasoning", "filesystem_read", "filesystem_write", "command", "repo_analysis", "coding", "review", "tool_free_review", "persistent_session", "cancel", "timeout", "process_cleanup", "oma_task_execution"],
  qualificationProfile: "deepseek-harness-default",
  modes: { worker: true, coordinator: false },
  defaultConcurrency: 1,
});

const { validateIntegrationManifest } = require("../integration-contract.js");
const validatedDeepSeekHarnessManifest = validateIntegrationManifest(deepSeekHarnessManifest);

module.exports = { deepSeekHarnessManifest: validatedDeepSeekHarnessManifest, validateIntegrationManifest };
