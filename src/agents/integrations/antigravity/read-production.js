"use strict";
const fs = require("node:fs"), path = require("node:path"), crypto = require("node:crypto");
const { ScopedWorkerAdapter, scopedProcessInventory } = require("./scoped-worker-adapter.js");
const { createScopedReadLaunch, hash } = require("./scoped-read-policy.js");
const { relativePath } = require("./scoped-file-broker.js");
const { createProductionAdapter } = require("./session-production.js");
const { getAntigravityRuntimeIdentity } = require("../../../antigravity-process-adapter.js");
const { HOST_BRIDGE_DISPATCH, scopedRequirementsAllowed } = require("../../capability/bridge-dispatch.js");
const { loadRegistry } = require("../../registry/capability-registry.js");
const { listAgyProcesses } = require("./state-metadata.js");
const { withTemporaryReadPermissions } = require("../../../../scripts/agy-temporary-read-permissions.js");
const ROOT = path.resolve(__dirname, "../../../.."), PROFILE = "scoped_workspace_read";
const LOCK = path.join(ROOT, "work/runtime/antigravity-auth-context.lock");
const SCOPE = Object.freeze({ profile: PROFILE, tools: ["oma_workspace/read_file", "oma_workspace/list_files", "oma_workspace/search_text"], maxConcurrency: 1, timeoutMs: 90000, slaMs: 60000, nativeTools: "denied by Host PreToolUse", writable: false, command: false, qualificationVersion: 1 });
const EXECUTION_PROFILE = Object.freeze({ id: PROFILE, requires: ["transport", "structured_response", "filesystem_read", "timeout", "cancel", "process_cleanup", "oma_task_execution"], permissions: { filesystem: "host-manifest-read", command: "none", write: false } });
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const deny = code => { throw Object.assign(new Error(code), { code }); };
function within(root, target) { const rel = path.relative(root, target); return rel === "" || !rel.startsWith("..") && !path.isAbsolute(rel); }
function plainAncestors(location) {
  let cursor = path.resolve(location);
  for (;;) {
    if (fs.existsSync(cursor) && fs.lstatSync(cursor).isSymbolicLink()) deny("READ_HOST_PATH_REPARSE_DENIED");
    const parent = path.dirname(cursor); if (parent === cursor) break; cursor = parent;
  }
}
function acquireContextLock(location = LOCK) {
  location = path.resolve(location); plainAncestors(location); fs.mkdirSync(path.dirname(location), { recursive: true });
  try { fs.mkdirSync(location); } catch (e) { if (e.code === "EEXIST") deny("AGY_AUTH_CONTEXT_BUSY"); throw e; }
  const owner = { id: crypto.randomUUID(), pid: process.pid, at: new Date().toISOString() }, ownerFile = path.join(location, "owner.json");
  fs.writeFileSync(ownerFile, JSON.stringify(owner), { flag: "wx" });
  return { location, release() {
    plainAncestors(location);
    if (JSON.parse(fs.readFileSync(ownerFile, "utf8")).id !== owner.id) deny("AGY_AUTH_LOCK_OWNER_CHANGED");
    // Only this newly-created lock's own file and empty directory are removed.
    fs.unlinkSync(ownerFile); fs.rmdirSync(location);
  } };
}
function verifyReadBinding(record, identity, direct = false, root = ROOT) {
  if (!same(record?.scope, SCOPE) || !same(record?.implementationBinding?.scope, SCOPE)) deny("READ_SCOPE_NOT_APPROVED");
  const binding = record.implementationBinding;
  if (direct) {
    // This native component enforces the approved file-handle boundary. The
    // scoped launch also snapshots its live hooks, broker and config per task.
    const guard = path.join(root, "work/build/oma-file-guard/oma-file-guard.exe");
    if (!binding.hashes?.[guard] || !fs.existsSync(guard) || hash(guard) !== binding.hashes[guard]) deny("READ_FILE_GUARD_UNAVAILABLE");
    return;
  }
  if (binding.identity?.runtimeFingerprint !== identity.runtimeFingerprint || binding.identity?.runtimeVersion !== identity.runtimeVersion) deny("READ_IMPLEMENTATION_STALE");
  if (!record.productionBinding || !Object.keys(binding.hashes || {}).length || record.productionBinding[__filename] !== hash(__filename)) deny("READ_PRODUCTION_BINDING_REQUIRED");
  for (const [file, expected] of Object.entries(binding.hashes)) {
    if (record.productionBinding[file] && record.productionBinding[file] !== expected) deny("READ_IMPLEMENTATION_STALE");
  }
  for (const [file, expected] of Object.entries({ ...binding.hashes, ...record.productionBinding })) {
    if (!fs.existsSync(file) || hash(file) !== expected) deny("READ_IMPLEMENTATION_STALE");
  }
}
function validateHostGrant(spec, context, roots, evidenceRoot) {
  if (!spec || spec.runId !== context.runId || spec.ownerTaskId !== context.taskId) deny("READ_HOST_TASK_MISMATCH");
  if (Object.keys(spec).some(k => !["runId", "ownerTaskId", "workspace", "readFiles"].includes(k))) deny("READ_HOST_GRANT_OUT_OF_SCOPE");
  if (!path.isAbsolute(spec.workspace || "") || !Array.isArray(spec.readFiles) || !spec.readFiles.length || spec.readFiles.length > 2000) deny("READ_HOST_MANIFEST_REQUIRED");
  const workspace = path.resolve(spec.workspace); plainAncestors(workspace);
  if (workspace === path.parse(workspace).root || !fs.statSync(workspace).isDirectory() || !roots.some(r => within(r, workspace)) || within(workspace, evidenceRoot)) deny("READ_WORKSPACE_OUT_OF_SCOPE");
  const readFiles = spec.readFiles.map(file => relativePath(file));
  if (new Set(readFiles.map(f => f.toLowerCase())).size !== readFiles.length) deny("READ_DUPLICATE_MANIFEST_PATH");
  return { workspace, readFiles };
}
// Host factory: never consume grant, policy paths, diagnostic exceptions, or approval from Worker metadata.
function createReadProductionAdapter(options = {}) {
  const root = path.resolve(options.root || ROOT), configured = options.read;
  const base = options.baseAdapter || createProductionAdapter(options);
  if (options.maxConcurrency !== undefined && options.maxConcurrency !== 1) deny("READ_SERIAL_ONLY");
  if (configured && (typeof configured.authorizeTask !== "function" || !configured.permissionApproval)) deny("READ_HOST_AUTHORIZATION_REQUIRED");
  const registryProvider = configured?.registryProvider || (() => loadRegistry(path.join(root, "agents/registry.json")));
  const identityProvider = configured?.identityProvider || getAntigravityRuntimeIdentity;
  const roots = (configured?.workspaceRoots || [root]).map(r => path.resolve(r));
  const stateRoot = path.resolve(configured?.stateRoot || path.join(root, "work/runtime/agy-read"));
  if (!within(path.join(root, "work"), stateRoot)) deny("READ_STATE_OUT_OF_SCOPE");
  // Dependency overrides are trusted Host wiring for offline regression, not task input.
  const deps = configured?.hostDependencies || {};
  const transaction = deps.transaction || withTemporaryReadPermissions;
  const inventory = deps.inventory || (async () => ({ agy: await listAgyProcesses(), broker: scopedProcessInventory() }));
  const lockFactory = deps.lockFactory || (() => acquireContextLock());
  const active = new Map();
  return {
    healthCheck: () => base.healthCheck(), getRuntimeHealth: () => base.getRuntimeHealth?.(),
    cancel: async id => { const entry = active.get(id); entry?.controller.abort(); if (!entry || entry.fallback) await base.cancel(id); },
    async runTask(task, context = {}) {
      if (task.executionProfile !== PROFILE && context.requirements?.includes("filesystem_read")) deny("READ_PROFILE_REQUIRED");
      if (task.executionProfile === PROFILE && !configured) deny("READ_HOST_NOT_CONFIGURED");
      const lease = lockFactory(), controller = new AbortController(); active.set(task.taskId, { controller, fallback: task.executionProfile !== PROFILE });
      const abort = () => controller.abort(); context.abortSignal?.addEventListener("abort", abort, { once: true });
      if (context.abortSignal?.aborted) abort();
      let retainLock = false;
      try {
        if (controller.signal.aborted) return { status: "CANCELLED", error: { code: "CANCELLED_BEFORE_EXECUTION" } };
        if (task.executionProfile !== PROFILE) return await base.runTask(task, { ...context, abortSignal: controller.signal });
        const registry = registryProvider(), identity = identityProvider(), record = registry.agents?.antigravity?.capabilities?.filesystem_read;
        if (!same(registry.profiles?.[PROFILE], EXECUTION_PROFILE)) deny("READ_PROFILE_NOT_APPROVED");
        const requirements = [...new Set([...EXECUTION_PROFILE.requires, ...(context.requirements || [])])];
        if (!await scopedRequirementsAllowed(registry, "antigravity", requirements, identity, context)) deny("READ_CAPABILITY_NOT_VERIFIED");
        verifyReadBinding(record, identity, context[HOST_BRIDGE_DISPATCH], root);
        if ((context.requirements || []).some(c => !EXECUTION_PROFILE.requires.includes(c))) deny("READ_REQUIREMENTS_OUT_OF_SCOPE");
        if (!Number.isInteger(task.timeoutMs) || task.timeoutMs < 1000 || task.timeoutMs > 90000) deny("READ_DEADLINE_OUT_OF_SCOPE");
        const evidenceRoot = path.join(stateRoot, "task-" + crypto.randomUUID());
        const grant = validateHostGrant(structuredClone(await configured.authorizeTask(task, context)), context, roots, evidenceRoot);
        if (controller.signal.aborted) return { status: "CANCELLED", error: { code: "CANCELLED_BEFORE_EXECUTION" } };
        plainAncestors(evidenceRoot); fs.mkdirSync(evidenceRoot, { recursive: true });
        const contractPath = path.join(evidenceRoot, "contract.json");
        // Authorization lease is bounded independently of a deliberately shorter child deadline.
        fs.writeFileSync(contractPath, JSON.stringify({ version: 1, ...grant, expiresAt: new Date(Date.now() + SCOPE.timeoutMs).toISOString() }), { flag: "wx" });
        let result, transactionStarted = false;
        retainLock = true; // Unknown restoration/inventory outcome must keep the cross-process barrier.
        try {
          result = await transaction({ evidenceRoot, approvalNote: configured.permissionApproval }, async () => {
            transactionStarted = true;
            if (controller.signal.aborted) return { status: "CANCELLED", error: { code: "CANCELLED_BEFORE_EXECUTION" } };
            const spec = (deps.launchFactory || createScopedReadLaunch)({ root, launch: path.join(evidenceRoot, "launch"), evidenceRoot, contractPath, auditPath: path.join(evidenceRoot, "broker-audit.jsonl"),
              guardPath: path.join(root, "work/build/oma-file-guard/oma-file-guard.exe"), runtimeBinaryPath: identity.executable, userApproval: configured.permissionApproval,
              globalConfigPaths: [path.join(process.env.USERPROFILE, ".gemini/antigravity-cli/settings.json"), path.join(process.env.USERPROFILE, ".gemini/config/config.json")] });
            const scoped = deps.scopedFactory ? deps.scopedFactory(spec) : new ScopedWorkerAdapter({ root, authorizeTask: () => spec });
            return scoped.runTask(task, { ...context, abortSignal: controller.signal });
          });
        } finally {
          const receiptPath = path.join(evidenceRoot, "permission-transaction.json");
          const receipt = fs.existsSync(receiptPath) ? JSON.parse(fs.readFileSync(receiptPath, "utf8")) : null;
          const processes = await inventory();
          retainLock = Boolean(transactionStarted && receipt?.restored !== true || receipt && receipt.restored !== true || processes.agy.length || processes.broker.length);
          if (retainLock) deny("READ_CONTEXT_RECOVERY_REQUIRED");
        }
        verifyReadBinding(record, identity, context[HOST_BRIDGE_DISPATCH], root);
        return { ...result, metadata: { ...result.metadata, readProduction: { profile: PROFILE, evidenceRoot, hostRunId: context.runId, hostTaskId: context.taskId, settingsRestored: true } } };
      } finally {
        active.delete(task.taskId); context.abortSignal?.removeEventListener("abort", abort);
        if (!retainLock) lease.release();
      }
    },
  };
}
function registerReadProduction(runtimeRegistry, options = {}) {
  // Use the existing uniform integration contract and its runtime queue.
  const { registerAntigravity } = require("./index.js");
  return registerAntigravity(runtimeRegistry, { ...options, adapter: createReadProductionAdapter(options) });
}
module.exports = { PROFILE, SCOPE, EXECUTION_PROFILE, verifyReadBinding, validateHostGrant, acquireContextLock, createReadProductionAdapter, registerReadProduction, hash };
