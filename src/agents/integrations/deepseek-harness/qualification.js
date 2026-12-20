"use strict";

const { createQualificationProfile } = require("../integration-contract.js");
const { deepSeekHarnessManifest } = require("./manifest.js");

const qualificationIds = Object.freeze({
  health: "deepseek-harness-bridge-health-v1",
  transport: "deepseek-harness-transport-v1",
  structuredResponse: "deepseek-harness-structured-response-v1",
  reasoning: "deepseek-harness-reasoning-v1",
  isolatedArtifact: "deepseek-harness-isolated-artifact-v1",
  timeout: "deepseek-harness-timeout-v1",
  cancel: "deepseek-harness-cancel-v1",
  processCleanup: "deepseek-harness-process-cleanup-v1",
  repoAnalysis: "deepseek-harness-repo-analysis-v1",
  persistentSession: "deepseek-harness-persistent-session-v1",
  review: "deepseek-harness-review-v1",
  toolFreeReview: "deepseek-harness-tool-free-review-v1",
});

function createDeepSeekHarnessQualifications(runners = {}) {
  const probes = [
    ["health", "transport", "low"], ["transport", "transport", "low"], ["structuredResponse", "structured_response", "low"], ["reasoning", "reasoning", "medium"],
    ["isolatedArtifact", "filesystem_write", "high"], ["timeout", "timeout", "medium"], ["cancel", "cancel", "medium"],
    ["processCleanup", "process_cleanup", "high"], ["filesystemRead", "filesystem_read", "high"], ["command", "command", "high"],
    ["repoAnalysis", "repo_analysis", "high"], ["coding", "coding", "high"], ["review", "review", "medium"], ["toolFreeReview", "tool_free_review", "high"], ["persistentSession", "persistent_session", "high"],
  ].map(([name, capability, riskLevel]) => ({ id: name, qualificationId: qualificationIds[name] || `deepseek_harness-${name}-v1`, capability, riskLevel }));
  const byProbeId = Object.fromEntries(Object.keys(qualificationIds).map((name) => [name, runners[name]]));
  return createQualificationProfile(deepSeekHarnessManifest, probes, byProbeId);
}

module.exports = { createDeepSeekHarnessQualifications, qualificationIds };
