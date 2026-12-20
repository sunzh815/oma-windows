"use strict";

const { validateIntegrationManifest } = require("../integration-contract.js");

const codexManifest = validateIntegrationManifest({
  agentId: "codex",
  displayName: "Codex",
  integrationVersion: "0.1.0",
  runtime: { type: "process", adapterId: "codex-process", versionDiscovery: "codex --version", healthCheck: "executable resolution and version invocation" },
  roles: ["owner", "reviewer", "planner", "researcher"],
  declaredCapabilities: ["transport", "structured_response", "reasoning", "filesystem_read", "filesystem_write", "command", "coding", "test_execution", "review", "cancel", "timeout", "process_cleanup", "oma_task_execution"],
  qualificationProfile: "codex-default",
  modes: { worker: true, coordinator: false },
  defaultConcurrency: 1,
});

module.exports = { codexManifest };
