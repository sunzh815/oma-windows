"use strict";

const path = require("node:path");

const TASK_TYPES = new Set(["file_create", "file_edit", "document_edit", "docx", "xlsx", "pdf", "code", "generic"]);
const ACCEPTANCE_KINDS = new Set(["exists", "non_empty", "exact_text", "contains", "contains_all", "docx_open", "docx_contains", "docx_title", "xlsx_open", "pdf_open"]);

function isObject(value) { return value !== null && typeof value === "object" && !Array.isArray(value); }

function normalizeRelativePath(value, field) {
  if (typeof value !== "string" || !value.trim()) throw new TypeError(`${field} must be a non-empty relative path`);
  const portable = value.replace(/\\/g, "/");
  if (path.posix.isAbsolute(portable) || path.win32.isAbsolute(value) || portable.includes("\0")) throw new TypeError(`${field} must remain relative`);
  if (portable.split("/").some(segment => /[:<>|"?*\x00-\x1f]/.test(segment) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(segment)
    || (segment !== "." && segment !== ".." && /[. ]$/.test(segment)))) throw new TypeError(`${field} contains an unsupported workspace path`);
  const normalized = path.posix.normalize(portable);
  if (normalized === "." || normalized === ".." || normalized.startsWith("../")) throw new TypeError(`${field} escapes its workspace`);
  return normalized;
}

function isProtectedWorkerPath(value) {
  const normalized = String(value).replace(/\\/g, "/");
  const segments = normalized.split("/");
  const base = segments.at(-1).toLowerCase();
  if (segments.some((segment) => segment.toLowerCase() === ".git")) return true;
  if (/^\.env(?:\..+)?$/i.test(base)) return true;
  if ([".npmrc", ".pypirc", "credentials", "credentials.json", "secrets", "secrets.json"].includes(base)) return true;
  return normalized.toLowerCase() === "agents/registry.json" || normalized.toLowerCase().endsWith("/agents/registry.json");
}

function normalizeAcceptance(item, index, outputs) {
  if (!isObject(item) || !ACCEPTANCE_KINDS.has(item.kind)) throw new TypeError(`workerContract.acceptance[${index}] has an unsupported kind`);
  const normalized = { kind: item.kind };
  if (item.path !== undefined) {
    normalized.path = normalizeRelativePath(item.path, `workerContract.acceptance[${index}].path`);
    if (!outputs.has(normalized.path)) throw new TypeError(`workerContract.acceptance[${index}].path must name a declared output`);
  } else {
    throw new TypeError(`workerContract.acceptance[${index}].path is required`);
  }
  const stringKinds = new Set(["exact_text", "contains", "docx_contains", "docx_title"]);
  if (stringKinds.has(item.kind) && typeof item.value !== "string") throw new TypeError(`workerContract.acceptance[${index}].value must be text`);
  if (item.kind === "contains_all" && !(Array.isArray(item.value) && item.value.every((entry) => typeof entry === "string"))) throw new TypeError(`workerContract.acceptance[${index}].value must be a text array`);
  if (item.value !== undefined) normalized.value = Array.isArray(item.value) ? [...item.value] : item.value;
  return normalized;
}

function normalizeWorkerContract(value) {
  if (!isObject(value)) throw new TypeError("workerContract must be an object");
  const workspace = normalizeRelativePath(value.workspace, "workerContract.workspace");
  const taskType = value.taskType || "generic";
  if (!TASK_TYPES.has(taskType)) throw new TypeError("workerContract.taskType is unsupported");
  if (!Array.isArray(value.outputs) || value.outputs.length === 0) throw new TypeError("workerContract.outputs must be a non-empty array");
  if (!Array.isArray(value.allowedChanges) || value.allowedChanges.length === 0) throw new TypeError("workerContract.allowedChanges must be a non-empty array");
  const outputs = [...new Set(value.outputs.map((entry, index) => normalizeRelativePath(entry, `workerContract.outputs[${index}]`)))];
  const allowedChanges = [...new Set(value.allowedChanges.map((entry, index) => normalizeRelativePath(entry, `workerContract.allowedChanges[${index}]`)))];
  for (const candidate of [...outputs, ...allowedChanges]) if (isProtectedWorkerPath(candidate)) throw new TypeError(`workerContract path is protected: ${candidate}`);
  const allowed = new Set(allowedChanges);
  for (const output of outputs) if (!allowed.has(output)) throw new TypeError(`Declared output is not an allowed change: ${output}`);
  const outputSet = new Set(outputs);
  const acceptance = value.acceptance === undefined ? [] : value.acceptance;
  if (!Array.isArray(acceptance)) throw new TypeError("workerContract.acceptance must be an array when provided");
  return {
    workspace,
    taskType,
    outputs,
    allowedChanges,
    acceptance: acceptance.map((entry, index) => normalizeAcceptance(entry, index, outputSet)),
  };
}

function isPathInside(root, candidate) {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

// A test contract selects existing test files. It cannot specify an executable,
// arguments, environment, or any outputs to import back into the workspace.
function normalizeTestContract(value) {
  if (!isObject(value) || Object.keys(value).some(key => !["workspace", "testFiles"].includes(key))) {
    throw new TypeError("testContract accepts only workspace and testFiles");
  }
  const workspace = normalizeRelativePath(value.workspace, "testContract.workspace");
  if (!Array.isArray(value.testFiles) || !value.testFiles.length || value.testFiles.length > 64) {
    throw new TypeError("testContract.testFiles requires 1 to 64 exact test paths");
  }
  const testFiles = value.testFiles.map(file => normalizeRelativePath(file, "testContract.testFiles"));
  if (testFiles.some(file => isProtectedWorkerPath(file) || !/\.[cm]?js$/i.test(file))
    || new Set(testFiles.map(file => file.toLowerCase())).size !== testFiles.length) {
    throw new TypeError("testContract requires distinct JavaScript test files inside the workspace");
  }
  return { workspace, testFiles };
}

function testContractScopeAllowed(task) {
  const requires = task.requires ?? task.requirements ?? [];
  return task.role === "owner" && !task.workerContract && !task.executionProfile
    && Array.isArray(requires) && ["test_execution", "command", "filesystem_read"].every(cap => requires.includes(cap))
    && requires.every(cap => ["test_execution", "command", "filesystem_read", "transport", "structured_response",
      "cancel", "timeout", "process_cleanup", "oma_task_execution"].includes(cap));
}

module.exports = { ACCEPTANCE_KINDS, TASK_TYPES, isPathInside, isProtectedWorkerPath, normalizeRelativePath, normalizeWorkerContract, normalizeTestContract, testContractScopeAllowed };
