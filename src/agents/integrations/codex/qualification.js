"use strict";

const { codexManifest } = require("./manifest.js");
const { createQualificationProfile } = require("../integration-contract.js");

const probes = Object.freeze([
  { id: "transport", capability: "transport", riskLevel: "low" },
  { id: "structured-response", capability: "structured_response", riskLevel: "low" },
  { id: "reasoning", capability: "reasoning", riskLevel: "medium" },
  { id: "timeout", capability: "timeout", riskLevel: "medium" },
  { id: "cancel", capability: "cancel", riskLevel: "medium" },
  { id: "process-cleanup", capability: "process_cleanup", riskLevel: "high" },
  { id: "oma-task-execution", capability: "oma_task_execution", riskLevel: "medium" },
  { id: "filesystem-read", capability: "filesystem_read", riskLevel: "high" },
  { id: "filesystem-write", capability: "filesystem_write", riskLevel: "high" },
  { id: "command", capability: "command", riskLevel: "high" },
  { id: "coding", capability: "coding", riskLevel: "high" },
  { id: "test-execution", capability: "test_execution", riskLevel: "high", prerequisites: ["command", "filesystem_read"] },
  { id: "review", capability: "review", riskLevel: "medium" },
]);

function createCodexQualifications(runners = {}) { return createQualificationProfile(codexManifest, probes, runners); }

module.exports = { createCodexQualifications, probes };
