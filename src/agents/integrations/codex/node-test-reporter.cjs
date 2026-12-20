"use strict";

// Runs inside the Codex sandbox, as the parent Node test runner's reporter.
// Project stdout is an event, never forwarded into the result channel.
const path = require("node:path");

module.exports = async function* report(events) {
  const counts = { tests: 0, passed: 0, failed: 0, cancelled: 0, skipped: 0, todo: 0 };
  const byFile = new Map();
  const wrapperFiles = new Set();
  const relative = file => path.relative(process.cwd(), path.resolve(file)).split(path.sep).join("/");
  const syntaxFiles = new Set();
  let timedOut = false;
  for await (const { type, data } of events) {
    if (type === "test:stderr" && /^SyntaxError:/m.test(data.message)) syntaxFiles.add(path.resolve(data.file));
    if (type === "test:fail" && data.details?.error?.failureType === "testTimeoutFailure") timedOut = true;
    if (["test:pass", "test:fail"].includes(type) && data.file && data.line === 1 && data.column === 1 && data.name
      && path.resolve(data.name) === path.resolve(data.file)) wrapperFiles.add(relative(data.file));
    if (type !== "test:summary") continue;
    if (data.file) {
      // Node treats an empty file as a passing wrapper test. Only actual
      // per-file runner summaries count registered tests.
      byFile.set(relative(data.file), Object.fromEntries(Object.keys(counts).map(key => [key, data.counts[key]])));
      for (const key of Object.keys(counts)) counts[key] += data.counts[key];
      continue;
    }
    const syntaxError = [...syntaxFiles].some(file => !byFile.has(relative(file)));
    for (const file of wrapperFiles) if (!byFile.has(file)) byFile.set(file, Object.fromEntries(Object.keys(counts).map(key => [key, 0])));
    yield JSON.stringify({ protocol: 1, success: data.success, counts, byFile: Object.fromEntries(byFile), timedOut, syntaxError }) + "\n";
  }
};
