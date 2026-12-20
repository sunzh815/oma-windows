"use strict";
const fs = require("node:fs"), path = require("node:path"), crypto = require("node:crypto");
const { PersistentSessionAdapter } = require("./persistent-session-adapter.js");
const { AntigravityProcessAdapter, getAntigravityRuntimeIdentity } = require("../../../antigravity-process-adapter.js");
const { loadRegistry } = require("../../registry/capability-registry.js");
const { HOST_BRIDGE_DISPATCH, scopedRequirementsAllowed } = require("../../capability/bridge-dispatch.js");
const PROFILE = "persistent_session_tool_free";
const SCOPE = Object.freeze({ profile: PROFILE, tools: "none", maxConcurrency: 1, timeoutMs: 90000, resume: "Host-bound explicit task session only", historyReinjection: false });
const EXECUTION_PROFILE = Object.freeze({ id: PROFILE, requires: ["transport", "structured_response", "persistent_session", "timeout", "cancel", "process_cleanup", "oma_task_execution"], permissions: { filesystem: "none", command: "none", write: false } });
const hash = file => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const deny = code => { throw Object.assign(new Error(code), { code }); };
function verifySessionBinding(record, identity, direct = false) {
  if (!same(record?.scope, SCOPE) || !same(record?.implementationBinding?.scope, SCOPE)) deny("SESSION_SCOPE_NOT_APPROVED");
  if (direct) return;
  const binding = record.implementationBinding;
  if (binding.identity.runtimeFingerprint !== identity.runtimeFingerprint || binding.identity.runtimeVersion !== identity.runtimeVersion) deny("SESSION_IMPLEMENTATION_STALE");
  const hashes = { ...binding.hashes, ...record.productionBinding };
  if (!record.productionBinding || !Object.keys(binding.hashes || {}).length) deny("SESSION_IMPLEMENTATION_BINDING_REQUIRED");
  for (const file of [__filename, path.join(__dirname, "index.js")]) {
    if (record.productionBinding[file] !== hash(file)) deny("SESSION_IMPLEMENTATION_STALE");
  }
  for (const [file, expected] of Object.entries(binding.hashes)) {
    if (record.productionBinding[file] && record.productionBinding[file] !== expected) deny("SESSION_IMPLEMENTATION_STALE");
  }
  for (const [file, expected] of Object.entries(hashes)) {
    if (!fs.existsSync(file) || hash(file) !== expected) deny("SESSION_IMPLEMENTATION_STALE");
  }
}
// Host configuration only; never consume session handles, authorization or paths from Worker metadata.
function createProductionAdapter(options = {}) {
  const root = path.resolve(options.root || process.cwd());
  const base = options.baseAdapter || new AntigravityProcessAdapter(options);
  const configured = options.session;
  const registryProvider = configured?.registryProvider || (() => loadRegistry(path.join(root, "agents/registry.json")));
  const identityProvider = configured?.identityProvider || getAntigravityRuntimeIdentity;
  let session = null;
  if (configured) {
    if (options.maxConcurrency && options.maxConcurrency !== 1) deny("SESSION_SERIAL_ONLY");
    if (typeof configured.authorizeTask !== "function") deny("SESSION_HOST_AUTHORIZATION_REQUIRED");
    session = new PersistentSessionAdapter({ root, stateRoot: configured.stateRoot, baseAdapter: base, identityProvider,
      ...(configured.processInventory ? { processInventory: configured.processInventory } : {}),
      ...(configured.managerFactory ? { managerFactory: configured.managerFactory } : {}),
      authorizeTask: async (task, context) => {
        const registry = registryProvider(), identity = identityProvider();
        if (!same(registry.profiles[PROFILE], EXECUTION_PROFILE)) deny("SESSION_PROFILE_NOT_APPROVED");
        const requirements = [...new Set([...EXECUTION_PROFILE.requires, ...(context.requirements || [])])];
        if (!await scopedRequirementsAllowed(registry, "antigravity", requirements, identity, context)) deny("SESSION_CAPABILITY_NOT_VERIFIED");
        verifySessionBinding(registry.agents.antigravity.capabilities.persistent_session, identity, context[HOST_BRIDGE_DISPATCH]);
        if ((context.requirements || []).some(cap => !EXECUTION_PROFILE.requires.includes(cap))) deny("SESSION_REQUIREMENTS_OUT_OF_SCOPE");
        const spec = await configured.authorizeTask(task, context);
        if (!spec || spec.runId !== context.runId || spec.ownerTaskId !== context.taskId) deny("SESSION_HOST_TASK_MISMATCH");
        return spec;
      } });
  }
  return {
    healthCheck: () => base.healthCheck(),
    getRuntimeHealth: () => base.getRuntimeHealth?.(),
    cancel: id => session ? session.cancel(id) : base.cancel(id),
    runTask: async (task, context = {}) => {
      if (task.executionProfile === PROFILE) {
        if (!session) deny("SESSION_HOST_NOT_CONFIGURED");
        return session.runTask(task, context);
      }
      if (context.requirements?.includes("persistent_session")) deny("SESSION_PROFILE_REQUIRED");
      if (context[HOST_BRIDGE_DISPATCH] && context.requirements?.some(cap => cap === "review" || cap === "tool_free_review")) {
        if (!task.metadata?.reviewPackage || context.metadata?.role !== "reviewer") deny("REVIEW_PACKAGE_INVALID");
        if (task.executionProfile && task.executionProfile !== "reviewer_safe") deny("REVIEW_PROFILE_OUT_OF_SCOPE");
        return base.runTask({ ...task, executionProfile: "reviewer_safe" }, context);
      }
      return base.runTask(task, context);
    },
  };
}
module.exports = { createProductionAdapter, verifySessionBinding, PROFILE, SCOPE, EXECUTION_PROFILE, hash };
