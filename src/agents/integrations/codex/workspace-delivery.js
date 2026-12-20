"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { randomUUID, createHash } = require("node:crypto");
const { normalizeWorkerContract } = require("../../../execution/workspace-contract.js");
const { snapshotWorkspace, changedWorkspaceFiles } = require("../../../execution/workspace-snapshot.js");
const { captureReviewChanges } = require("../../../workflow/host-text-review.js");

const supported = new Set(["exists", "non_empty", "exact_text", "contains", "contains_all"]);
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
const snapshot = dir => snapshotWorkspace(dir, { rejectProtected: true });

function verifyOutputs(contract, after) {
  for (const relative of contract.outputs) {
    if (!after.files.has(relative)) fail("REQUIRED_ARTIFACT_MISSING", relative);
  }
  for (const check of contract.acceptance) {
    const bytes = after.files.get(check.path).content;
    const text = bytes.toString("utf8");
    if ((check.kind === "non_empty" && !bytes.length) ||
        (check.kind === "exact_text" && !bytes.equals(Buffer.from(check.value))) ||
        (check.kind === "contains" && !text.includes(check.value)) ||
        (check.kind === "contains_all" && !check.value.every(value => text.includes(value)))) {
      fail("ARTIFACT_ACCEPTANCE_FAILED", check.path);
    }
  }
}

// Import only verified outputs into the Host workspace. Compare the source
// again under the Host commit lock, so a concurrent edit wins over this job.
function commit(root, before, after, changed) {
  const key = createHash("sha256").update(fs.realpathSync(root)).digest("hex");
  const lock = path.join(path.dirname(root), ".oma-commit-" + key);
  const fd = fs.openSync(lock, "wx");
  const applied = [], created = [];
  function write(relative, entry) {
    const dest = path.join(root, relative);
    if (!entry) { fs.unlinkSync(dest); return; }
    const missing = [];
    for (let dir = path.dirname(dest); !fs.existsSync(dir); dir = path.dirname(dir)) missing.push(dir);
    for (const dir of missing.reverse()) { fs.mkdirSync(dir); created.push(dir); }
    const tmp = path.join(path.dirname(dest), ".oma-import-" + randomUUID());
    try {
      fs.writeFileSync(tmp, entry.content, { flag: "wx", mode: entry.mode });
      fs.renameSync(tmp, dest);
    } finally { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); }
  }
  try {
    if (fs.realpathSync(root) !== root) fail("WORKSPACE_CHANGED_DURING_TASK", "The workspace directory changed before delivery");
    const current = snapshot(root);
    if (changedWorkspaceFiles(before, current).length || [...before.directories].some(d => !current.directories.has(d))) {
      fail("WORKSPACE_CHANGED_DURING_TASK", "The source workspace changed before delivery");
    }
    for (const file of changed) { write(file, after.files.get(file)); applied.push(file); }
  } catch (error) {
    for (const file of applied.reverse()) write(file, before.files.get(file));
    for (const dir of created.reverse()) if (fs.existsSync(dir) && !fs.readdirSync(dir).length) fs.rmdirSync(dir);
    throw error;
  } finally { fs.closeSync(fd); fs.unlinkSync(lock); }
}

async function deliverWorkspace(task, context, run) {
  const contract = normalizeWorkerContract(task.metadata.workerContract);
  if (task.metadata?.resolvedExecutionProfile?.permissions?.filesystem !== "workspace-write"
    || !context.requirements?.some(cap => cap === "filesystem_write" || cap === "coding")) fail("WORKSPACE_WRITE_NOT_AUTHORIZED", "A writable Host profile is required");
  if (contract.acceptance.some(check => !supported.has(check.kind))) fail("ARTIFACT_ACCEPTANCE_UNSUPPORTED", "This bridge cannot check the requested document format");
  const root = fs.realpathSync(task.cwd);
  const before = snapshot(root);
  const stage = fs.mkdtempSync(path.join(path.dirname(root), "codex-delivery-"));
  let cleanupSafe = true;
  let receipt;
  try {
    for (const dir of before.directories) fs.mkdirSync(path.join(stage, dir), { recursive: true });
    for (const [file, entry] of before.files) fs.writeFileSync(path.join(stage, file), entry.content, { mode: entry.mode });
    const scope = ["This is an isolated file copy with no Git metadata. Work in the current directory. The Host compares the delivered bytes against the original.",
      "Allowed changes: " + JSON.stringify(contract.allowedChanges), "Required outputs: " + JSON.stringify(contract.outputs)].join("\n");
    const result = await run({ ...task, cwd: stage, prompt: task.prompt + "\n" + scope }, { ...context, cwd: stage });
    receipt = result;
    cleanupSafe = result.error?.code !== "CODEX_CLEANUP_FAILED";
    if (result.status !== "SUCCESS") return result;
    const after = snapshot(stage);
    const changed = changedWorkspaceFiles(before, after);
    if (changed.some(file => !contract.allowedChanges.includes(file))) fail("WORKSPACE_CHANGE_DENIED", "The Worker changed an undeclared file");
    verifyOutputs(contract, after);
    if (context.abortSignal?.aborted) return { status: "CANCELLED", error: { code: "CANCELLED", message: "Cancelled before artifact delivery" } };
    commit(root, before, after, changed);
    return { ...result, artifacts: contract.outputs.map(file => ({ path: file, kind: "file", verified: true, sha256: after.files.get(file).hash })),
      metadata: { ...result.metadata, deliveryWorkspace: root, changedFiles: changed, reviewChanges: captureReviewChanges(contract.allowedChanges, changed, before, after) } };
  } catch (cause) {
    if (receipt) cause.workerReceipt = receipt;
    throw cause;
  } finally {
    if (cleanupSafe && fs.existsSync(stage) && fs.lstatSync(stage).isDirectory() && fs.realpathSync(stage) === stage) fs.rmSync(stage, { recursive: true });
  }
}

module.exports = { deliverWorkspace };
