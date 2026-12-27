"use strict";

const { validateIntegrationManifest } = require("../integration-contract.js");

const antigravityManifest = validateIntegrationManifest({
  agentId: "antigravity",
  displayName: "Antigravity",
  integrationVersion: "0.1.0",
  runtime: { type: "direct-process", adapterId: "antigravity-process", versionDiscovery: "release SHA-256 or agy --version", healthCheck: "launcher and executable resolution" },
  roles: ["owner", "reviewer", "critic", "researcher"],
  declaredCapabilities: ["transport", "structured_response", "reasoning", "filesystem_read", "filesystem_write", "command", "coding", "repo_analysis", "test_execution", "persistent_session", "review", "tool_free_review", "cancel", "timeout", "process_cleanup", "oma_task_execution"],
  qualificationProfile: "antigravity-default",
  modes: { worker: true, coordinator: false },
  defaultConcurrency: 1,
});

module.exports = { antigravityManifest, validateIntegrationManifest };
