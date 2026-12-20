"use strict";

const { assertReceipt } = require("./task-state-machine.js");

function verifyEvidence({ receipt, requiredEvidence = [] }) {
  assertReceipt(receipt);
  if (!Array.isArray(requiredEvidence)) throw new TypeError("requiredEvidence must be an array");
  const missing = [];
  for (const kind of requiredEvidence) {
    if (kind === "file_diff" && receipt.changedFiles.length === 0) missing.push(kind);
    else if (kind === "command_receipt" && receipt.commandReceipts.length === 0) missing.push(kind);
    else if (kind === "test_result" && !receipt.testResult) missing.push(kind);
    else if (kind === "artifact" && receipt.artifactPaths.length === 0) missing.push(kind);
    else if (!["file_diff", "command_receipt", "test_result", "artifact"].includes(kind)) throw new TypeError(`Unknown evidence kind: ${kind}`);
  }
  return { passed: missing.length === 0, requiredEvidence: [...requiredEvidence], missing };
}

module.exports = { verifyEvidence };
