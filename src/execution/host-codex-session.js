"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { AsyncLocalStorage } = require("node:async_hooks");
const { createHash } = require("node:crypto");
const { isDeepStrictEqual: same } = require("node:util");
const { matchingSessionGrant, normalizeSessionContract, sessionScopeAllowed, scope } = require("./session-contract");
const { HOST_BRIDGE_DISPATCH } = require("../agents/capability/bridge-dispatch");
const { CodexProcessAdapter, runtimeIdentity } = require("../agents/integrations/codex/adapter");
const { RuntimeAvailabilityGuard } = require("../mcp/runtime-availability-guard");
const { FileRunStore } = require("../plan/file-run-store");

const root = path.resolve(__dirname, "../..");
const workerRoot = path.join(root, "work", "agent-workspaces");
const sessionRoot = path.join(root, "work", "codex-task-sessions");
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const prerequisites = ["structured_response", "oma_task_execution", "cancel", "timeout", "process_cleanup"];
const files = ["src/execution/host-codex-session.js", "src/mcp/registry-reloading-server.js",
  "src/agents/integrations/codex/session-route.js", "src/agents/integrations/codex/session-argv.js",
  "src/agents/integrations/codex/task-session.js", "src/agents/integrations/codex/adapter.js",
  "src/execution/owned-process-supervisor.js", "scripts/lib/codex-restricted-launch.js",
  "src/execution/session-contract.js", "src/agents/integrations/codex/index.js",
  "src/agents/capability/bridge-dispatch.js", "src/plan/plan-schema.js",
  "src/execution/runtime-registry.js", "src/execution/oma-execution-bridge.js",
  "src/plan/plan-submission-host.js", "src/mcp/runtime-availability-guard.js", "scripts/oma-mcp-stdio.js"];
function sessionDeliveryFingerprint() {
  return Object.fromEntries(files.map(file => [file, digest(fs.readFileSync(path.join(root, file)))]));
}
const loadedFingerprint = sessionDeliveryFingerprint();
function sessionBaseFingerprint(record) {
  const { sessionGrant, ...base } = record;
  const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === "object"
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
  return digest(JSON.stringify(canonical(base)));
}

function validGrant(caps) {
  const base = caps?.persistent_session, grant = base?.sessionGrant;
  if (base?.status !== "NOT_VERIFIED" || grant?.status !== "VERIFIED" || !matchingSessionGrant(grant.scope) ||
      !prerequisites.every(name => caps[name]?.status === "VERIFIED") ||
      !same(grant.hostDeliveryBinding, loadedFingerprint) || sessionBaseFingerprint(base) !== grant.baseRecordSha256 ||
      !grant.evidence?.length || grant.binding?.platform !== process.platform) return false;
  const { receipt, receiptSha256 } = grant.approvalAuthority || {};
  if (typeof receipt !== "string" || !base.evidence.includes(receipt) || path.isAbsolute(receipt)) return false;
  const file = path.resolve(root, receipt);
  if (!["qualification", "approvals"].some(dir => file.startsWith(path.join(root, "work", dir) + path.sep))) return false;
  try {
    return fs.realpathSync(file) === file && fs.statSync(file).isFile() && digest(fs.readFileSync(file)) === receiptSha256;
  } catch { return false; }
}

const activeRun = new AsyncLocalStorage();
const receivers = new WeakSet();
const failure = code => Object.assign(new Error(code), { code });
const requireMatch = ok => { if (!ok) throw failure("SESSION_HOST_BINDING_MISMATCH"); };

function canonicalStateRoot() {
  const real = fs.existsSync(sessionRoot) ? sessionRoot : path.dirname(sessionRoot);
  return fs.realpathSync(real) === real && fs.statSync(real).isDirectory();
}
function matchesRuntime(adapter, binding) {
  const live = runtimeIdentity({ executable: adapter.executable, env: adapter.env });
  return live.version === binding.runtimeVersion && live.runtimeFingerprint === binding.runtimeFingerprint &&
    live.commandTool === binding.commandTool && live.platform === binding.platform;
}

// Follow-ups can be supplied only by the currently executing, persisted plan.
// The async context and single-use ticket also isolate simultaneous Host instances.
function installReceiver(adapter) {
  if (receivers.has(adapter)) return;
  const runTask = adapter.runTask.bind(adapter);
  adapter.runTask = (task, context = {}) => {
    if (!task.metadata?.sessionContract && !context.requirements?.includes("persistent_session")) return runTask(task, context);
    const active = activeRun.getStore(), row = active?.remaining.get(context.taskId);
    const meta = task.metadata;
    requireMatch(row && context[HOST_BRIDGE_DISPATCH] && active.runId === context.runId && active.adapter === adapter &&
      context.agentId === "codex" && row.role === meta?.role && context.taskId === meta.originalTaskId &&
      active.planId === meta.planId && same(context.requirements, row.requires) && !meta.sessionContract &&
      sessionScopeAllowed({ ...meta, requirements: context.requirements, executionProfile: task.executionProfile }) &&
      !meta.reviewPackage && !meta.resolvedExecutionProfile && !meta.nestedOmaRun &&
      path.dirname(task.cwd) === path.join(workerRoot, "codex") && context.cwd === task.cwd &&
      /^task-[a-z0-9]+$/i.test(path.basename(task.cwd)) && fs.realpathSync(task.cwd) === task.cwd && canonicalStateRoot());
    active.remaining.delete(row.taskId);
    if (!matchesRuntime(adapter, active.binding)) throw failure("SESSION_RUNTIME_BINDING_CHANGED");
    const timeoutMs = active.timeoutMs;
    return runTask({ ...task, timeoutMs, metadata: { ...meta, sessionContract: normalizeSessionContract(row.sessionContract) } },
      { ...context, timeoutMs });
  };
  receivers.add(adapter);
}

function installCodexSessionHost(gateway, raw) {
  const host = gateway?.planHost, pool = gateway?.runtimeRegistry, entry = pool?.resolve("codex");
  const outer = entry?.adapter, inner = outer instanceof RuntimeAvailabilityGuard ? outer.adapter : outer;
  const bridge = host?.executionBridge, policy = host?.dispatchPolicy;
  const caps = raw.agents.codex?.capabilities;
  if (process.platform !== scope.platform || !(host?.runStore instanceof FileRunStore) || !policy ||
      !(inner instanceof CodexProcessAdapter) || inner.supportsSessionContract !== true || entry.maxConcurrency !== 1 ||
      bridge?.workerWorkspaceRoot !== workerRoot || bridge.projectRoot !== root || !validGrant(caps)) return;
  const grant = caps.persistent_session.sessionGrant;
  try {
    if (!canonicalStateRoot() || !matchesRuntime(inner, grant.binding)) return;
  } catch { return; }
  installReceiver(inner);
  if (inner !== outer && !("supportsSessionContract" in outer))
    Object.defineProperty(outer, "supportsSessionContract", { get: () => inner.supportsSessionContract === true });
  const effective = gateway.capabilityRegistry, agent = effective.agents.codex;
  const view = { ...effective, agents: { ...effective.agents, codex: {
    ...agent, capabilities: { ...agent.capabilities, persistent_session: grant }
  } } };
  Object.defineProperty(view, "toJSON", { value: () => raw });
  gateway.capabilityRegistry = host.registry = policy.registry = view;

  const execute = bridge.execute.bind(bridge);
  async function executeSessions(plan, options = {}) {
    const sessions = plan?.tasks?.filter(row => row.resolvedAssignment?.resolvedOwner === "codex" && row.sessionContract);
    if (!sessions?.length) return execute(plan, options);
    const record = host.runStore.getRun(options.runId);
    requireMatch(options.dispatchPolicy === policy && record?.status === "RUNNING" && record.runId === options.runId &&
      same(record.resolvedPlan, plan) && sessions.every(row => row.resolvedAssignment.resolvedAgent === "codex" && sessionScopeAllowed(row)));
    const remaining = new Map(sessions.map(row => [row.taskId, row]));
    const scopedPolicy = Object.create(policy);
    scopedPolicy.preflightResolvedPlan = prepared => {
      requireMatch(prepared.runId === options.runId && prepared.planId === plan.planId);
      const tasks = prepared.tasks.map(task => {
        const row = remaining.get(task.taskId);
        if (!row) return task;
        requireMatch(task.agentId === "codex" && task.role === row.role && task.goal === row.goal &&
          same(task.requirements, row.requires) && same(task.dependsOn, row.dependsOn) &&
          task.omaTask?.assignee === "codex" && task.omaTask.description === row.goal);
        return { ...task, sessionContract: normalizeSessionContract(row.sessionContract) };
      });
      return policy.preflightResolvedPlan({ ...prepared, tasks });
    };
    const configured = process.env.OMA_EXECUTION_TIMEOUT_MS?.trim() ? bridge.timeoutMs : scope.maxDurationMs;
    const timeoutMs = Math.min(scope.maxDurationMs, configured, entry.defaults?.timeoutMs ?? scope.maxDurationMs);
    return activeRun.run({ adapter: inner, binding:grant.binding, runId: record.runId, planId: plan.planId, remaining, timeoutMs },
      () => execute(plan, { ...options, dispatchPolicy: scopedPolicy }));
  }
  host.executionBridge = new Proxy(bridge, {
    get(target, key) {
      if (key === "execute") return executeSessions;
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    }
  });
}

module.exports = { installCodexSessionHost, sessionDeliveryFingerprint, sessionBaseFingerprint };
