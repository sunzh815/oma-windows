"use strict";

const countsFields = ["tests", "passed", "failed", "cancelled", "skipped", "todo"];
function publicCounts(counts) {
  if (!countsFields.every(key => Number.isSafeInteger(counts?.[key]) && counts[key] >= 0)) return null;
  return Object.fromEntries(countsFields.map(key => [key, counts[key]]));
}

// Only the adapter's structured observations for the files in this Host task
// can enter a review or the public MCP result. Leave raw command output private.
function testReceiptForTask(planned, result) {
  const files = planned?.testContract?.testFiles;
  const receipt = result?.metadata?.testExecution;
  if (!Array.isArray(files) || !files.length || !receipt || !Number.isInteger(receipt.exitCode)
    || !["PASS", "FAIL", "SYNTAX_ERROR", "NO_TESTS_EXECUTED", "TEST_TIMEOUT"].includes(receipt.outcome)
    || !Array.isArray(receipt.testFiles) || receipt.testFiles.length !== files.length
    || !files.every((file, index) => receipt.testFiles[index] === file)) return null;
  const counts = publicCounts(receipt.counts);
  if (!counts) return null;
  const byFile = [];
  for (const file of files) {
    const perFile = publicCounts(receipt.byFile?.[file]);
    const sha256 = receipt.inputHashes?.[file];
    if (!perFile || typeof sha256 !== "string" || !/^[a-f0-9]{64}$/.test(sha256)) return null;
    byFile.push({file, sha256, counts: perFile});
  }
  if (!countsFields.every(key => byFile.reduce((total, row) => total + row.counts[key], 0) === counts[key])) return null;
  return {outcome: receipt.outcome, exitCode: receipt.exitCode, counts, files: byFile};
}

module.exports = { testReceiptForTask };
