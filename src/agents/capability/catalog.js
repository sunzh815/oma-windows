"use strict";

const CAPABILITY_CATALOG = Object.freeze([
  "transport", "structured_response", "reasoning",
  "filesystem_read", "filesystem_write", "command",
  "repo_analysis", "coding", "test_execution", "review", "tool_free_review",
  "persistent_session", "cancel", "timeout", "process_cleanup", "oma_task_execution",
]);

function assertKnownCapability(capability) {
  if (!CAPABILITY_CATALOG.includes(capability)) throw new TypeError(`Unknown capability: ${capability}`);
}

module.exports = { CAPABILITY_CATALOG, assertKnownCapability };
