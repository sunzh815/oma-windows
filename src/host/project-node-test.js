"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { createHash, randomUUID } = require("node:crypto");
const { normalizeRelativePath, normalizeTestContract, isProtectedWorkerPath } = require("../execution/workspace-contract");

// Used exclusively with Host-approved, byte-pinned project code. Node's
// permission switches restrict routine I/O; they are not an OS sandbox.
const stageParent = path.resolve(__dirname, "../../work/project-node-test-staging");
const reporter = `
module.exports = async function* report(events) {
  const cases = [];
  const path = require("node:path");
  let emptyWrappers = 0;
  let failedWrappers = 0;
  for await (const {type, data} of events) {
    if ((type === "test:pass" || type === "test:fail") && data.details.type === "test") {
      // File wrappers represent empty suites or load errors, not test cases.
      if (data.file && data.line === 1 && data.column === 1 && path.resolve(data.name) === path.resolve(data.file)) {
        if (type === "test:pass") emptyWrappers++;
        else failedWrappers++;
        continue;
      }
      const status = data.skip ? "SKIP" : data.todo ? "PENDING" : type === "test:pass" ? "PASS" : "FAIL";
      const error = data.details.error;
      cases.push({name: String(data.name).slice(0, 250), status,
        ...(status === "FAIL" && error && {message:String(error.cause?.message || error.message).slice(0, 1024)})});
    }
    if (type === "test:summary" && !data.file) {
      process.send({success: data.success, counts: {...data.counts, tests:data.counts.tests-emptyWrappers-failedWrappers,
        passed:data.counts.passed-emptyWrappers, failed:data.counts.failed-failedWrappers}, cases});
    }
  }
};`;

function exactPath(file) {
  const absolute = path.resolve(file);
  if (path.relative(absolute, fs.realpathSync.native(absolute)) !== "") throw Error("Redirected path: " + file);
  return absolute;
}

function readApprovedFile(file, digest) {
  const fd = fs.openSync(exactPath(file), "r");
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4 * 1024 * 1024) throw Error("Unsupported input file: " + file);
    const bytes = fs.readFileSync(fd);
    if (createHash("sha256").update(bytes).digest("hex") !== digest) throw Error("Approved hash mismatch: " + path.basename(file));
    return bytes;
  } finally {
    fs.closeSync(fd);
  }
}

function runFile(stage, file, args, timeoutMs, signal) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...args, "./" + file], {
      cwd: stage, shell: false, windowsHide: true, env: { SystemRoot: process.env.SystemRoot },
      stdio: ["ignore", "ignore", "pipe", "ipc"]
    });
    let stopped, report, messages = 0, stderr = "";
    const stop = reason => {
      if (!stopped) { stopped = reason; child.kill("SIGKILL"); }
    };
    const cancel = () => stop("CANCELLED");
    const deadline = setTimeout(() => stop("TIMEOUT"), timeoutMs);
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", chunk => { stderr = (stderr + chunk).slice(-2048); });
    child.on("message", message => { if (++messages === 1) report = message; });
    child.on("error", reject);
    child.once("close", (exitCode, exitSignal) => {
      clearTimeout(deadline);
      signal?.removeEventListener("abort", cancel);
      const counts = report?.counts;
      let status = stopped || "ERROR";
      if (!stopped && messages === 1 && typeof report?.success === "boolean" && report.success === (exitCode === 0)
        && ["tests","passed","failed","cancelled","skipped","todo"].every(key => Number.isSafeInteger(counts?.[key]) && counts[key] >= 0)
        && Array.isArray(report.cases)) {
        status = !report.success ? "FAIL" : counts.passed ? "PASS" : "NO_TESTS";
      }
      resolve({ file, status, exitCode, exitSignal, tests: counts?.tests || 0, passed: counts?.passed || 0,
        failed: counts?.failed || 0, cases: report?.cases || [], ...(status === "ERROR" && {detail: stderr || "Missing test runner summary"}),
        ...(status === "FAIL" && stderr && {detail: stderr}) });
    });
    signal?.addEventListener("abort", cancel, {once: true});
    if (signal?.aborted) cancel();
  });
}

async function runApprovedNodeTests({profile, signal}) {
  const receipt = {executor: "oma_host", platform: process.platform, runtime: process.version, profileId: profile?.id,
    status: "ERROR", exitCode: null, tests: 0, passed: 0, failed: 0, cases: [], byFile: [], cleanupComplete: false};
  let stage;
  try {
    if (process.platform !== "win32" || !process.allowedNodeEnvironmentFlags.has("--permission")
      || !process.allowedNodeEnvironmentFlags.has("--test-isolation")) throw Error("Native Windows Node with permissions and test isolation control is required");
    if (!profile?.id || !path.isAbsolute(profile.workspace) || !Number.isSafeInteger(profile.timeoutMs)
      || profile.timeoutMs < 1 || profile.timeoutMs > 90000) throw Error("Invalid approved project test profile");
    const workspace = exactPath(profile.workspace);
    const {testFiles} = normalizeTestContract({workspace:"project", testFiles: profile.tests});
    const files = Object.entries(profile.files);
    if (!files.length || files.length > 64 || !testFiles.every(file => Object.hasOwn(profile.files, file))
      || new Set(files.map(([file])=>file.toLowerCase())).size !== files.length) throw Error("Invalid approved input manifest");
    fs.mkdirSync(stageParent, {recursive: true});
    stage = fs.mkdtempSync(path.join(exactPath(stageParent), "suite-"));
    const args = ["--permission", "--no-global-search-paths", "--test", "--test-isolation=none"];
    const names = profile.caseNames;
    if (names !== undefined) {
      if (!Array.isArray(names) || !names.length || names.length > 32 || new Set(names).size !== names.length ||
          names.some(name => typeof name !== "string" || !name.length || name.length > 200 || /[\x00-\x1f]/.test(name))) {
        throw Error("Invalid approved test case names");
      }
      const literals = names.map(name => name.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&"));
      args.push("--test-name-pattern=^(?:" + literals.join("|") + ")$");
    }
    for (const [file, digest] of files) {
      if (normalizeRelativePath(file, "input") !== file || !/\.[cm]?js$/i.test(file) || isProtectedWorkerPath(file)
        || file.split("/").some(s => s.toLowerCase() === "node_modules") || !/^[a-f0-9]{64}$/.test(digest)) throw Error("Invalid approved source or test");
      const bytes = readApprovedFile(path.join(workspace, file), digest);
      const target = path.join(stage, file);
      fs.mkdirSync(path.dirname(target), {recursive: true});
      fs.writeFileSync(target, bytes, {flag:"wx"});
      args.push("--allow-fs-read=" + target);
    }
    const reportFile = ".oma-" + randomUUID() + ".cjs";
    fs.writeFileSync(path.join(stage, reportFile), reporter, {flag:"wx"});
    fs.writeFileSync(path.join(stage, "package.json"), '{"type":"commonjs"}', {flag:"wx"});
    args.push("--allow-fs-read=" + path.join(stage, "package.json"), "--allow-fs-read=" + path.join(stage, reportFile), "--test-reporter=./" + reportFile);
    const deadline = performance.now() + profile.timeoutMs;
    for (const file of testFiles) {
      const remaining = Math.ceil(deadline - performance.now());
      if (signal?.aborted || remaining <= 0) { receipt.status = signal?.aborted ? "CANCELLED" : "TIMEOUT"; break; }
      const result = await runFile(stage, file, args, remaining, signal);
      receipt.byFile.push(result);
      receipt.cases.push(...result.cases.map(item => ({...item, file})));
      for (const key of ["tests", "passed", "failed"]) receipt[key] += result[key];
      if (["TIMEOUT", "CANCELLED", "ERROR"].includes(result.status)) {
        receipt.status = result.status;
        receipt.exitCode = result.exitCode;
        break;
      }
    }
    if (receipt.byFile.length === testFiles.length && receipt.byFile.every(r => ["PASS","FAIL","NO_TESTS"].includes(r.status))) {
      receipt.status = receipt.byFile.some(r => r.status === "FAIL") ? "FAIL" :
        receipt.byFile.some(r => r.status === "NO_TESTS") ? "NO_TESTS" : "PASS";
      receipt.exitCode = receipt.byFile.find(r => r.exitCode !== 0)?.exitCode ?? 0;
      if (names && receipt.status === "PASS" &&
          (receipt.cases.length !== names.length || !names.every(name => receipt.cases.some(item => item.name === name && item.status === "PASS")))) {
        receipt.status = "ERROR";
        receipt.detail = "Selected cases differ from the approved test set";
      }
    }
    receipt.inputHashes = {...profile.files};
  } catch (error) {
    receipt.status = "ERROR";
    receipt.detail = error.message;
  } finally {
    try {
      if (stage) fs.rmSync(exactPath(stage), {recursive:true});
      receipt.cleanupComplete = true;
    } catch (error) { receipt.status = "ERROR"; receipt.detail = "Staging cleanup failed: " + error.message; }
  }
  return receipt;
}

module.exports = {runApprovedNodeTests};
