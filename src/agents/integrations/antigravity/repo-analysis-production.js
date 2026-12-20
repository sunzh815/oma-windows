"use strict";
const fs = require("node:fs"), path = require("node:path"), crypto = require("node:crypto");
const { isDeepStrictEqual: same } = require("node:util");
const { SCOPE } = require("./repo-analysis-qualification.js");
const { createReadProductionAdapter, validateHostGrant, verifyReadBinding, hash, PROFILE: READ_PROFILE, EXECUTION_PROFILE: READ_EXECUTION } = require("./read-production.js");
const { ScopedFileBroker } = require("./scoped-file-broker.js");
const { loadRegistry } = require("../../registry/capability-registry.js");
const { HOST_BRIDGE_DISPATCH, scopedRequirementsAllowed } = require("../../capability/bridge-dispatch.js");
const { getAntigravityRuntimeIdentity } = require("../../../antigravity-process-adapter.js");
const ROOT = path.resolve(__dirname, "../../../.."), PROFILE = SCOPE.profile;
const EXECUTION_PROFILE = Object.freeze({ id: PROFILE, requires: [...READ_EXECUTION.requires, "reasoning", "repo_analysis"], permissions: { filesystem: "host-manifest-read-snapshot", command: "none", write: false } });
const deny = code => { throw Object.assign(new Error(code), { code }); };
const within = (base, target) => { const rel = path.relative(base, target); return !rel.startsWith("..") && !path.isAbsolute(rel); };
function verifyRepoBinding(record, identity, direct = false) {
  if (!same(record?.scope, SCOPE) || !same(record?.implementationBinding?.scope, SCOPE)) deny("REPO_SCOPE_NOT_APPROVED");
  if (direct) return;
  const binding = record.implementationBinding;
  if (binding.identity?.runtimeVersion !== identity.runtimeVersion || binding.identity?.runtimeFingerprint !== identity.runtimeFingerprint) deny("REPO_IMPLEMENTATION_STALE");
  if (!Object.keys(binding.hashes || {}).length || record.productionBinding?.[__filename] !== hash(__filename)) deny("REPO_PRODUCTION_BINDING_REQUIRED");
  for (const [file, expected] of Object.entries(binding.hashes)) if (record.productionBinding[file] && record.productionBinding[file] !== expected) deny("REPO_IMPLEMENTATION_STALE");
  for (const [file, expected] of Object.entries({ ...binding.hashes, ...record.productionBinding })) if (!fs.existsSync(file) || hash(file) !== expected) deny("REPO_IMPLEMENTATION_STALE");
}
function prepareSnapshot(spec, context, roots, stateRoot, guardPath) {
  for (let cursor = path.resolve(stateRoot);;) {
    if (fs.existsSync(cursor) && fs.lstatSync(cursor).isSymbolicLink()) deny("REPO_STATE_REPARSE_DENIED");
    const parent = path.dirname(cursor); if (parent === cursor) break; cursor = parent;
  }
  // Host authorization and the qualified handle guard both run before any AGY spawn.
  const grant = validateHostGrant(spec, context, roots, stateRoot);
  if (grant.readFiles.length > SCOPE.maxFiles || grant.readFiles.some(f => !f.endsWith(".js"))) deny("REPO_MANIFEST_OUT_OF_SCOPE");
  const broker = new ScopedFileBroker({ version: 1, ...grant, maxFileBytes: SCOPE.maxTotalBytes, expiresAt: new Date(Date.now() + 15000).toISOString() }, { guardPath, auditPath: path.join(stateRoot, "source-check.jsonl") });
  const entries = grant.readFiles.map(f => broker.read(f));
  if (entries.reduce((n, e) => n + e.bytes, 0) > SCOPE.maxTotalBytes) deny("REPO_BYTES_OUT_OF_SCOPE");
  // The bounded snapshot is a separate Host artifact. Source mutations after this
  // point cannot enlarge the data accessible to the Worker or replace its content.
  fs.mkdirSync(stateRoot, { recursive: true });
  const directory = fs.mkdtempSync(path.join(stateRoot, "snapshot-")), workspace = path.join(directory, "workspace"); fs.mkdirSync(workspace);
  const manifest = [];
  for (const e of entries) {
    let bytes = Buffer.from(e.text, "utf8");
    if (bytes.length + 3 === e.bytes) bytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), bytes]);
    if (bytes.length !== e.bytes || crypto.createHash("sha256").update(bytes).digest("hex") !== e.sha256) deny("REPO_SNAPSHOT_ENCODING_MISMATCH");
    const file = path.join(workspace, e.path); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, bytes, { flag: "wx" });
    manifest.push({ path: e.path, bytes: e.bytes, sha256: e.sha256 });
  }
  fs.writeFileSync(path.join(directory, "manifest.json"), JSON.stringify({ hostRunId: context.runId, hostTaskId: context.taskId, sourceWorkspace: grant.workspace, workspace, files: manifest }, null, 2), { flag: "wx" });
  return { directory, workspace, manifest, runId: context.runId, ownerTaskId: context.taskId, readFiles: grant.readFiles };
}
function verifySnapshot(snapshot) {
  const actual = fs.readdirSync(snapshot.workspace, { recursive: true }).filter(f => fs.statSync(path.join(snapshot.workspace, f)).isFile()).map(f => f.replace(/\\/g, "/")).sort();
  if (!same(actual, snapshot.readFiles.slice().sort()) || snapshot.manifest.some(f => hash(path.join(snapshot.workspace, f.path)) !== f.sha256)) deny("REPO_SNAPSHOT_CHANGED");
}
function createRepoAnalysisProductionAdapter(options = {}) {
  if (options.maxConcurrency !== undefined && options.maxConcurrency !== 1) deny("REPO_SERIAL_ONLY");
  const root = path.resolve(options.root || ROOT), configured = options.repoAnalysis;
  if (configured && (typeof configured.authorizeTask !== "function" || !configured.permissionApproval)) deny("REPO_HOST_AUTHORIZATION_REQUIRED");
  const registryProvider = configured?.registryProvider || (() => loadRegistry(path.join(root, "agents/registry.json")));
  const identityProvider = configured?.identityProvider || getAntigravityRuntimeIdentity;
  const roots = (configured?.workspaceRoots || [root]).map(p => path.resolve(p));
  const stateRoot = path.resolve(configured?.stateRoot || path.join(root, "work/runtime/agy-repo-analysis"));
  if (!within(path.join(root, "work"), stateRoot)) deny("REPO_STATE_OUT_OF_SCOPE");
  const active = new Map(), snapshots = new Map();
  async function check(context) {
    const registry = registryProvider(), identity = identityProvider(), record = registry.agents?.antigravity?.capabilities?.repo_analysis;
    if (!same(registry.profiles?.[PROFILE], EXECUTION_PROFILE)) deny("REPO_PROFILE_NOT_APPROVED");
    if (!await scopedRequirementsAllowed(registry, "antigravity", EXECUTION_PROFILE.requires, identity, context)) deny("REPO_CAPABILITY_NOT_VERIFIED");
    verifyRepoBinding(record, identity, context[HOST_BRIDGE_DISPATCH]);
    verifyReadBinding(registry.agents.antigravity.capabilities.filesystem_read, identity, context[HOST_BRIDGE_DISPATCH], root);
    return { record, identity };
  }
  const fallback = createReadProductionAdapter(options);
  const scoped = configured ? createReadProductionAdapter({ ...options, read: { stateRoot: path.join(stateRoot, "read"), workspaceRoots: [stateRoot], registryProvider, identityProvider,
    permissionApproval: configured.permissionApproval,
    authorizeTask: async (task, context) => {
      const original = active.get(task.taskId); if (!original) deny("REPO_HOST_TASK_MISMATCH");
      await check(original.context); // Recheck after the shared auth-context lock is held.
      const spec = structuredClone(await configured.authorizeTask(original.task, original.context));
      const snapshot = prepareSnapshot(spec, original.context, roots, path.join(stateRoot, "sources"), path.join(root, "work/build/oma-file-guard/oma-file-guard.exe"));
      snapshots.set(task.taskId, snapshot);
      return { runId: context.runId, ownerTaskId: context.taskId, workspace: snapshot.workspace, readFiles: snapshot.readFiles };
    } } }) : null;
  return {
    healthCheck: () => fallback.healthCheck(), getRuntimeHealth: () => fallback.getRuntimeHealth(),
    cancel: id => active.has(id) ? scoped.cancel(id) : fallback.cancel(id),
    async runTask(task, context = {}) {
      if (task.executionProfile !== PROFILE) {
        if (context.requirements?.includes("repo_analysis")) deny("REPO_PROFILE_REQUIRED");
        return fallback.runTask(task, context);
      }
      if (!scoped) deny("REPO_HOST_NOT_CONFIGURED");
      if ((context.requirements || []).some(c => !EXECUTION_PROFILE.requires.includes(c))) deny("REPO_REQUIREMENTS_OUT_OF_SCOPE");
      if (!Number.isInteger(task.timeoutMs) || task.timeoutMs < 1000 || task.timeoutMs > SCOPE.timeoutMs) deny("REPO_DEADLINE_OUT_OF_SCOPE");
      const checked = await check(context); active.set(task.taskId, { task, context });
      try {
        // Target capability is checked above; the unchanged transport accepts only
        // its own read prerequisites. No unverified target is admitted here.
        const result = await scoped.runTask({ ...task, executionProfile: READ_PROFILE, metadata: undefined }, { ...context, requirements: READ_EXECUTION.requires });
        const snapshot = snapshots.get(task.taskId);
        if (snapshot) verifySnapshot(snapshot);
        verifyRepoBinding(checked.record, checked.identity, context[HOST_BRIDGE_DISPATCH]);
        return { ...result, metadata: { ...result.metadata, repoAnalysis: { profile: PROFILE, hostRunId: context.runId, hostTaskId: context.taskId, snapshot: snapshot || null, originalRequirements: context.requirements || [] } } };
      } finally { active.delete(task.taskId); snapshots.delete(task.taskId); }
    },
  };
}
function registerRepoAnalysisProduction(registry, options = {}) {
  return require("./index.js").registerAntigravity(registry, { ...options, adapter: createRepoAnalysisProductionAdapter(options) });
}
module.exports = { PROFILE, SCOPE, EXECUTION_PROFILE, verifyRepoBinding, prepareSnapshot, verifySnapshot, createRepoAnalysisProductionAdapter, registerRepoAnalysisProduction };
