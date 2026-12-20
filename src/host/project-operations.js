"use strict";

const fs = require("node:fs");
const path = require("node:path");
const {spawn} = require("node:child_process");
const {createHash} = require("node:crypto");
const {normalizeRelativePath, isProtectedWorkerPath} = require("../execution/workspace-contract");
const {runApprovedNodeTests} = require("./project-node-test");

const root = path.resolve(__dirname, "../..");
const configFile = path.join(root, "config/project-tests.json");
const validId = value => typeof value === "string" && /^[a-z0-9][a-z0-9-]{0,63}$/.test(value);
const denied = () => Object.assign(new Error("Project operation is not registered"), {code:"PROJECT_OPERATION_NOT_APPROVED"});

function projectProfile(project) {
  if (!validId(project)) throw denied();
  const profiles = JSON.parse(fs.readFileSync(configFile, "utf8"));
  if (!Object.hasOwn(profiles, project)) throw denied();
  const profile = profiles[project];
  if (normalizeRelativePath(profile.workspace, "workspace") !== profile.workspace) throw denied();
  return {...profile, id:project, workspace:path.resolve(root, profile.workspace)};
}

function getProjectOperations(project) {
  const profile = projectProfile(project);
  const describe = rows => Object.entries(rows || {}).map(([id, {description}]) => ({id, description}));
  return {commands:describe(profile.commands), tests:describe(profile.testSets)};
}

// Parse approved source from the bytes we hashed. Node never reopens the file.
function syntaxInput(profile, file) {
  if (normalizeRelativePath(file, "input") !== file || !/\.[cm]?js$/i.test(file) ||
      isProtectedWorkerPath(file) || !Object.hasOwn(profile.files, file)) throw denied();
  const absolute = path.join(profile.workspace, file);
  if (path.relative(absolute, fs.realpathSync.native(absolute)) !== "") throw denied();
  const fd = fs.openSync(absolute, "r");
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4 * 1024 * 1024) throw denied();
    const bytes = fs.readFileSync(fd);
    if (createHash("sha256").update(bytes).digest("hex") !== profile.files[file]) {
      throw Object.assign(new Error("The approved source file has changed"), {code:"PROJECT_INPUT_CHANGED"});
    }
    return bytes;
  } finally { fs.closeSync(fd); }
}

function commandSpec(profile, op) {
  switch (op.type) {
    case "node-version": return {executable:process.execPath, args:["--version"]};
    case "node-check": return {executable:process.execPath, args:["--check", "-"],
      input:syntaxInput(profile, op.file), inputHashes:{[op.file]:profile.files[op.file]}};
    case "windows-version": return {executable:path.join(process.env.SystemRoot, "System32", "cmd.exe"), args:["/d","/c","ver"]};
    default: throw denied();
  }
}

function runCommand({executable, args, input, inputHashes = {}}, timeoutMs, signal) {
  return new Promise(resolve => {
    const child = spawn(executable, args, {shell:false, windowsHide:true, cwd:path.dirname(executable),
      env:{SystemRoot:process.env.SystemRoot}, stdio:["pipe","pipe","pipe"]});
    let stopped, launchError, stdout = "", stderr = "";
    function stop(reason) {
      if (stopped) return;
      stopped = reason;
      child.kill();
    }
    const abort = () => stop("CANCELLED");
    const timer = setTimeout(() => stop("TIMEOUT"), timeoutMs);
    signal?.addEventListener("abort", abort, {once:true});
    child.stdout.setEncoding("utf8").on("data", chunk => {stdout = (stdout + chunk).slice(-4096);});
    child.stderr.setEncoding("utf8").on("data", chunk => {stderr = (stderr + chunk).slice(-4096);});
    child.once("error", error => {launchError = error.message;});
    child.stdin.on("error", error => {
      if (error.code !== "EPIPE" && !stopped) launchError = error.message;
    });
    child.once("close", (exitCode, exitSignal) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      const status = stopped || (launchError || exitCode === null ? "ERROR" : exitCode === 0 ? "PASS" : "FAIL");
      resolve({status, exitCode, exitSignal, stdout, stderr, inputHashes, cleanupComplete:true,
        executable, arguments:args, ...(launchError && {detail:launchError})});
    });
    child.stdin.end(input);
    if (signal?.aborted) abort();
  });
}

async function executeProjectOperation(request) {
  const {project, kind, id, timeoutMs, signal} = request || {};
  const attribution = {executor:"oma_host", platform:process.platform, project, kind, id};
  try {
    if (Object.keys(request || {}).some(key => !["project","kind","id","timeoutMs","signal"].includes(key)) ||
        !["command","test"].includes(kind) || !validId(id)) throw denied();
    if (process.platform !== "win32") throw Error("Native Windows execution is unavailable");
    const profile = projectProfile(project);
    const limits = [profile.timeoutMs, timeoutMs ?? profile.timeoutMs];
    if (!limits.every(value => Number.isSafeInteger(value) && value > 0 && value <= 90000)) throw denied();
    const limit = Math.min(...limits);
    const options = kind === "command" ? profile.commands : profile.testSets;
    if (!options || !Object.hasOwn(options,id)) throw denied();
    if (signal?.aborted) return {...attribution,status:"CANCELLED",exitCode:null,cleanupComplete:true};
    const operation = options[id];
    if (kind === "command") return {...attribution, ...await runCommand(commandSpec(profile, operation), limit, signal)};
    if (!Array.isArray(operation.files) || !operation.files.length ||
        !operation.files.every(file => profile.tests.includes(file))) throw denied();
    return {...attribution, ...await runApprovedNodeTests({profile:{...profile, tests:operation.files,
      caseNames:operation.caseNames, timeoutMs:limit}, signal})};
  } catch (error) {
    return {...attribution,status:"ERROR",exitCode:null,cleanupComplete:true,detail:error.message,
      error:{code:error.code || "PROJECT_OPERATION_ERROR", message:error.message}};
  }
}

module.exports = {getProjectOperations, executeProjectOperation};
