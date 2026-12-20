"use strict";

const { antigravityManifest } = require("./manifest.js");
const { createQualificationProfile } = require("../integration-contract.js");

const probes = Object.freeze([
  { id: "transport", capability: "transport", riskLevel: "low" },
  { id: "structured-response", capability: "structured_response", riskLevel: "low" },
  { id: "timeout", capability: "timeout", riskLevel: "medium" },
  { id: "cancel", capability: "cancel", riskLevel: "medium" },
  { id: "process-cleanup", capability: "process_cleanup", riskLevel: "high" },
  { id: "filesystem-read", capability: "filesystem_read", riskLevel: "high" },
  { id: "filesystem-write", capability: "filesystem_write", riskLevel: "high" },
  { id: "command", capability: "command", riskLevel: "high" },
  { id: "coding", capability: "coding", riskLevel: "high" },
  { id: "repo-analysis", capability: "repo_analysis", riskLevel: "high", prerequisites: ["filesystem_read"] },
  { id: "test-execution", capability: "test_execution", riskLevel: "high", prerequisites: ["command"] },
  { id: "persistent-session", capability: "persistent_session", riskLevel: "high" },
  { id: "review", capability: "review", riskLevel: "medium" },
]);

function createAntigravityQualifications(runners = {}) { return createQualificationProfile(antigravityManifest, probes, runners); }

module.exports = { createAntigravityQualifications, probes };
