"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { randomUUID, createHash } = require("node:crypto");
const { normalizeTestContract } = require("../../../execution/workspace-contract.js");
const { snapshotWorkspace, changedWorkspaceFiles } = require("../../../execution/workspace-snapshot.js");
const { eventKind } = require("../../../../scripts/lib/codex-restricted-launch.js");

const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
const snapshot = directory => snapshotWorkspace(directory, { rejectProtected: true });
const quote = value => "'" + value.replaceAll("'", "''") + "'";
const countKeys = ["tests", "passed", "failed", "cancelled", "skipped", "todo"];

function commandReceipt(events, command, testFiles) {
  const starts = [], ends = [];
  for (const event of events || []) {
    if (event.item?.type === "command_execution" && event.type === "item.started") starts.push(event.item);
    else if (event.item?.type === "command_execution" && event.type === "item.completed") ends.push(event.item);
    else if (eventKind(event) === "unexpected") fail("CODEX_TEST_UNEXPECTED_TOOL", "Unexpected runtime event during the test task");
  }
  const item = ends[0];
  if (starts.length !== 1 || ends.length !== 1 || !item.id || starts[0].id !== item.id || starts[0].command !== item.command ||
      !["completed", "failed"].includes(item.status) || !Number.isInteger(item.exit_code)) {
    fail("CODEX_TEST_RECEIPT_INVALID", "A single matching completed command and exit code are required");
  }
  const rendered = /^"([A-Za-z]:[^"\r\n]+\\(?:pwsh|powershell)\.exe)" -Command "([^"\r\n]*)"$/i.exec(item.command);
  if (!rendered || rendered[2].replaceAll("\\\\", "\\") !== command) fail("CODEX_TEST_COMMAND_MISMATCH", "The runtime command differs from the Host test command");
  const lines = String(item.aggregated_output || "").trim().split(/\r?\n/);
  let report;
  if (lines.length === 1) { try { report = JSON.parse(lines[0]); } catch {} }
  const validCounts = counts => countKeys.every(key => Number.isSafeInteger(counts?.[key]) && counts[key] >= 0);
  if (report?.protocol !== 1 || typeof report.success !== "boolean" || typeof report.timedOut !== "boolean" || typeof report.syntaxError !== "boolean" ||
      !validCounts(report.counts) || !report.byFile || Object.keys(report.byFile).length !== testFiles.length ||
      !testFiles.every(file => Object.hasOwn(report.byFile, file) && validCounts(report.byFile[file])) ||
      !countKeys.every(key => testFiles.reduce((total, file) => total + report.byFile[file][key], 0) === report.counts[key]) ||
      report.success !== (item.exit_code === 0) || report.success && (report.counts.failed || report.counts.cancelled || report.syntaxError || report.timedOut)) {
    fail("CODEX_TEST_REPORT_INVALID", "Missing or inconsistent report from the Host-supplied Node test reporter");
  }
  let outcome = "PASS";
  if (report.timedOut) outcome = "TEST_TIMEOUT";
  else if (report.syntaxError) outcome = "SYNTAX_ERROR";
  else if (!report.success) outcome = "FAIL";
  else if (testFiles.some(file => !report.byFile[file].passed)) outcome = "NO_TESTS_EXECUTED";
  return { outcome, counts: report.counts, byFile: report.byFile, command, commandId: item.id, exitCode: item.exit_code };
}

function unchanged(before, after) {
  return before.directories.size === after.directories.size &&
    [...before.directories].every(dir => after.directories.has(dir)) && !changedWorkspaceFiles(before, after).length;
}

function checkAssignedRoot(cwd) {
  if (!path.isAbsolute(cwd) || path.relative(cwd, fs.realpathSync(cwd)) !== "") {
    fail("CODEX_TEST_WORKSPACE_REDIRECTED", "The assigned workspace was redirected before verification");
  }
  return path.resolve(cwd);
}

async function runNodeSuite(task, run) {
  if (process.platform !== "win32") fail("CODEX_TEST_PLATFORM_UNSUPPORTED", "This test adapter requires Windows");
  const { testFiles } = normalizeTestContract(task.metadata?.testContract);
  const root = checkAssignedRoot(task.cwd);
  const source = snapshot(root);
  for (const file of testFiles) if (!source.files.has(file)) fail("CODEX_TEST_FILE_MISSING", file);
  const inputHashes = Object.fromEntries([...source.files].map(([name, file]) => [name, file.hash]));
  const stage = fs.mkdtempSync(path.join(path.dirname(root), "codex-tests-"));
  const reporter = ".oma-test-" + randomUUID() + ".cjs";
  let cleanupSafe = true;
  let result;
  try {
    for (const dir of source.directories) fs.mkdirSync(path.join(stage, dir), { recursive: true });
    for (const [file, entry] of source.files) fs.writeFileSync(path.join(stage, file), entry.content, { mode: entry.mode, flag: "wx" });
    const reporterBytes = fs.readFileSync(path.join(__dirname, "node-test-reporter.cjs"));
    fs.writeFileSync(path.join(stage, reporter), reporterBytes, { flag: "wx" });
    const before = snapshot(stage);
    const command = ["&", quote(process.execPath), "--test", "--test-concurrency=1", "--test-timeout=15000",
      quote("--test-reporter=./" + reporter), ...testFiles.map(file => quote("./" + file))].join(" ");
    const prompt = "In the current working directory use the shell tool exactly once. Execute the following exact PowerShell command verbatim. Do not run any other commands or inspect, edit or retry anything. Return the shell exit code.\n" + command;
    cleanupSafe = false;
    result = await run({ ...task, cwd: stage, prompt });
    const meta = result.metadata || {};
    cleanupSafe = result.error?.code !== "CODEX_CLEANUP_FAILED" && meta.cleanup?.complete === true;
    if (!cleanupSafe) fail("CODEX_TEST_CLEANUP_UNVERIFIED", "Test workspace retained because process cleanup could not be verified");
    if (!unchanged(before, snapshot(checkAssignedRoot(stage))) || !unchanged(source, snapshot(checkAssignedRoot(root)))) {
      fail("CODEX_TEST_INPUT_CHANGED", "Sources or the trusted reporter changed during testing");
    }
    if (result.status !== "SUCCESS") return result;
    if (meta.sandbox !== "read-only" || meta.exitCode !== 0 || !meta.cleanup.rootObserved || meta.cleanup.residuals?.length !== 0) {
      fail("CODEX_TEST_EXECUTION_UNVERIFIED", "Read-only sandbox, clean exit and owned-process evidence required");
    }
    const receipt = { ...commandReceipt(meta.events, command, testFiles), inputHashes,
      reporterHash: createHash("sha256").update(reporterBytes).digest("hex"), testFiles };
    return { ...result, status: receipt.outcome === "PASS" ? "SUCCESS" : "ERROR",
      output: JSON.stringify({ outcome: receipt.outcome, counts: receipt.counts, exitCode: receipt.exitCode }),
      error: receipt.outcome === "PASS" ? null : { code: "CODEX_TEST_" + receipt.outcome, message: receipt.outcome },
      metadata: { ...meta, testExecution: receipt } };
  } catch (cause) {
    if (result) cause.workerReceipt = result;
    throw cause;
  } finally {
    if (cleanupSafe && fs.existsSync(stage) && fs.realpathSync(stage) === stage) fs.rmSync(stage, { recursive: true });
  }
}

module.exports = { commandReceipt, runNodeSuite };
