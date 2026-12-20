"use strict";

const { randomUUID } = require("node:crypto");
const { HOST_BRIDGE_DISPATCH } = require("../agents/capability/bridge-dispatch.js");

const TERMINAL = new Set(["SUCCESS", "ERROR", "TIMEOUT", "CANCELLED"]);

function normalizeUsage(usage) {
  if (!usage || typeof usage !== "object") return null;
  const input = Number(usage.input_tokens ?? usage.inputTokens);
  const output = Number(usage.output_tokens ?? usage.outputTokens);
  return Number.isFinite(input) && Number.isFinite(output) ? { input_tokens: input, output_tokens: output } : null;
}

function normalizeTaskResult(request, raw, startedAt) {
  const rawStatus = String(raw?.status || (raw?.success === false ? "ERROR" : "SUCCESS")).toUpperCase();
  const status = TERMINAL.has(rawStatus) ? rawStatus : "ERROR";
  return {
    runId: request.runId,
    taskId: request.taskId,
    agentId: request.agentId,
    status,
    output: typeof raw?.output === "string" ? raw.output : (typeof raw?.response === "string" ? raw.response : ""),
    artifacts: Array.isArray(raw?.artifacts) ? raw.artifacts : [],
    usage: normalizeUsage(raw?.usage),
    durationMs: Number.isFinite(raw?.durationMs) ? raw.durationMs : Date.now() - startedAt,
    error: raw?.error || null,
    metadata: {
      ...(raw?.metadata && typeof raw.metadata === "object" ? raw.metadata : {}),
      ...(raw?.conversationId ? { conversationId: raw.conversationId } : {}),
    },
  };
}

class AgentRuntimeRegistry {
  constructor() { this.entries = new Map(); this.active = new Map(); }

  register({ agentId, adapter, maxConcurrency = 1, defaults = {} }) {
    if (!agentId || typeof agentId !== "string") throw new TypeError("agentId is required");
    if (!adapter || (typeof adapter.run !== "function" && typeof adapter.runTask !== "function")) throw new TypeError("Runtime adapter must implement run() or runTask()");
    if (!Number.isInteger(maxConcurrency) || maxConcurrency < 1) throw new TypeError("maxConcurrency must be a positive integer");
    if (this.entries.has(agentId)) throw new Error(`Runtime already registered: ${agentId}`);
    this.entries.set(agentId, { agentId, adapter, maxConcurrency, defaults: { ...defaults }, activeCount: 0, waiting: [] });
    return this;
  }

  resolve(agentId) { return this.entries.get(agentId) || null; }

  getRuntimeState(agentId) {
    const entry = this.resolve(agentId);
    if (!entry) return null;
    return {
      agentId: entry.agentId, maxConcurrency: entry.maxConcurrency, activeCount: entry.activeCount,
      queued: entry.waiting.map((waiter, index) => ({ runId: waiter.runId, taskId: waiter.taskId, queuedAt: waiter.queuedAt, queuePosition: index + 1 })),
      runtimeHealth: typeof entry.adapter.getRuntimeHealth === "function" ? entry.adapter.getRuntimeHealth() : null,
    };
  }

  async checkHealth(agentId) {
    const checkedAt = new Date().toISOString();
    const entry = this.resolve(agentId);
    if (!entry) return { agentId, registered: false, available: false, checkedAt, health: null, reason: { code: "UNKNOWN_RUNTIME" } };
    const result = await this.#health(entry);
    const details = result.value?.details || {};
    const error = result.value?.error || {};
    const version = result.value?.runtimeVersion || result.value?.runtime?.version;
    entry.lastObservedVersion = result.healthy && typeof version === "string" ? { version, observedAt: checkedAt, source: "bridge_health" } : null;
    return {
      agentId,
      registered: true,
      available: result.healthy,
      dispatchAvailable: result.value?.dispatchAvailable ?? result.healthy,
      checkedAt,
      health: result.value,
      reason: result.healthy ? null : { code: details.code || error.code || "RUNTIME_UNAVAILABLE", reason: details.reason || error.reason || null },
    };
  }

  async runTask(request, { direct = false } = {}) {
    const entry = this.resolve(request?.agentId);
    if (!entry) return normalizeTaskResult(request || {}, { status: "ERROR", error: { code: "UNKNOWN_RUNTIME", message: `No runtime registered for ${request?.agentId}` } }, Date.now());
    if (!request.runId || !request.taskId || !request.goal) throw new TypeError("runId, taskId, and goal are required");
    if (!direct) {
      const firstHealth = await this.#health(entry);
      if (!firstHealth.healthy) return this.#unavailable(request, firstHealth.value, Date.now());
    }
    const lease = await this.#acquire(entry, request);
    const startedAt = Date.now();
    if (lease.cancelled) return normalizeTaskResult(request, { status: "CANCELLED", error: { code: "CANCELLED", message: "Aborted while queued" }, metadata: { queue: lease.queue } }, startedAt);
    // Queued work observes any circuit opened while waiting. An ordinary idle
    // bridge handles the actual request without a separate version/probe call.
    if (!direct) {
      const postQueueHealth = await this.#health(entry);
      if (!postQueueHealth.healthy) { lease.release(); return this.#unavailable(request, postQueueHealth.value, startedAt, lease.queue); }
    }
    const runtimeTaskId = `${request.runId}:${request.taskId}:${randomUUID()}`;
    const activeKey = `${request.runId}:${request.taskId}`;
    const onAbort = () => { void this.#cancelEntry(entry, runtimeTaskId); };
    request.abortSignal?.addEventListener("abort", onAbort, { once: true });
    this.active.set(activeKey, { entry, runtimeTaskId, cancelled: false });
    try {
      if (request.abortSignal?.aborted) return normalizeTaskResult(request, { status: "CANCELLED", error: { code: "CANCELLED", message: "Aborted before execution" }, metadata: { queue: lease.queue } }, startedAt);
      const payload = { taskId: runtimeTaskId, prompt: request.goal, cwd: request.cwd, timeoutMs: request.timeoutMs, executionProfile: request.executionProfile, metadata: request.metadata };
      const context = direct ? { ...request, [HOST_BRIDGE_DISPATCH]: true } : request;
      if (direct && lease.queue.queued) {
        const transport = entry.adapter.transportForTask?.(payload, context);
        const health = entry.adapter.getRuntimeHealth?.(transport);
        if (health?.circuit === "OPEN" || ["UNAVAILABLE", "AUTH_BLOCKED"].includes(health?.status)) {
          return this.#unavailable(request, { details: { code: "AGENT_RUNTIME_UNAVAILABLE", reason: health.status === "AUTH_BLOCKED" ? "AUTH_BLOCKED" : health.lastFailure?.code || health.status } }, startedAt, lease.queue);
        }
      }
      const raw = typeof entry.adapter.runTask === "function" ? await entry.adapter.runTask(payload, context) : await entry.adapter.run(payload, context);
      if (direct && (raw?.status === undefined ? typeof raw?.success !== "boolean" : !TERMINAL.has(String(raw.status).toUpperCase()))) {
        return normalizeTaskResult(request, { status: "ERROR", error: { code: "BRIDGE_RECEIPT_INVALID", message: "The bridge did not return a terminal task receipt" } }, startedAt);
      }
      const version = raw?.runtimeVersion || raw?.metadata?.runtimeVersion;
      const observedRuntime = typeof version === "string"
        ? { version, observedAt: new Date().toISOString(), source: "task_receipt" } : entry.lastObservedVersion;
      return normalizeTaskResult(request, { ...raw, metadata: { ...(raw?.metadata || {}),
        ...(observedRuntime ? { observedRuntime } : {}), ...(lease.queue.queued ? { queue: lease.queue } : {}) } }, startedAt);
    } catch (cause) {
      return normalizeTaskResult(request, { status: request.abortSignal?.aborted ? "CANCELLED" : "ERROR", error: { code: cause?.code || "RUNTIME_ERROR", message: cause?.message || String(cause) } }, startedAt);
    } finally {
      request.abortSignal?.removeEventListener("abort", onAbort);
      this.active.delete(activeKey);
      lease.release();
    }
  }

  async cancelRun(runId) {
    const matches = [...this.active.entries()].filter(([key]) => key.startsWith(`${runId}:`));
    await Promise.all(matches.map(([, active]) => this.#cancelEntry(active.entry, active.runtimeTaskId)));
    return matches.length;
  }

  async #health(entry) {
    if (typeof entry.adapter.healthCheck !== "function") return { healthy: true, value: null };
    try {
      const value = await entry.adapter.healthCheck();
      return { healthy: value?.ok === true || value?.status === "SUCCESS", value };
    } catch (error) {
      return { healthy: false, value: { status: "ERROR", error: { code: "RUNTIME_HEALTHCHECK_ERROR", message: error?.message || String(error) } } };
    }
  }

  #unavailable(request, health, startedAt, queue = null) {
    const details = health?.details || {}; const error = health?.error || {};
    return normalizeTaskResult(request, { status: "ERROR", error: { code: details.code || error.code || "RUNTIME_UNAVAILABLE", reason: details.reason || error.reason || null, message: details.message || error.message || `Runtime unavailable for ${request.agentId}` }, metadata: { health, ...(queue ? { queue } : {}) } }, startedAt);
  }

  #lease(entry, queue) {
    entry.activeCount += 1; let released = false;
    return {
      queue,
      release: () => {
        if (released) return;
        released = true; entry.activeCount = Math.max(0, entry.activeCount - 1); this.#wake(entry);
      },
    };
  }

  #acquire(entry, request) {
    const signal = request.abortSignal;
    if (signal?.aborted) return Promise.resolve({ cancelled: true, queue: { queued: false, queuedAt: null, dequeuedAt: null, queuePosition: null } });
    if (entry.activeCount < entry.maxConcurrency) return Promise.resolve(this.#lease(entry, { queued: false, queuedAt: null, dequeuedAt: new Date().toISOString(), queuePosition: null }));
    const queuedAt = new Date().toISOString();
    return new Promise((resolve) => {
      const waiter = { runId: request.runId, taskId: request.taskId, queuedAt, signal, resolve, settled: false, onAbort: null };
      waiter.onAbort = () => {
        if (waiter.settled) return;
        const index = entry.waiting.indexOf(waiter); if (index >= 0) entry.waiting.splice(index, 1);
        waiter.settled = true; signal?.removeEventListener("abort", waiter.onAbort);
        resolve({ cancelled: true, queue: { queued: true, queuedAt, dequeuedAt: new Date().toISOString(), queuePosition: null } });
      };
      signal?.addEventListener("abort", waiter.onAbort, { once: true }); entry.waiting.push(waiter);
    });
  }

  #wake(entry) {
    while (entry.waiting.length) {
      const next = entry.waiting.shift();
      if (next.settled || next.signal?.aborted) { next.onAbort?.(); continue; }
      next.settled = true; next.signal?.removeEventListener("abort", next.onAbort);
      next.resolve(this.#lease(entry, { queued: true, queuedAt: next.queuedAt, dequeuedAt: new Date().toISOString(), queuePosition: 1 }));
      return;
    }
  }
  async #cancelEntry(entry, taskId) {
    const active = [...this.active.values()].find((candidate) => candidate.entry === entry && candidate.runtimeTaskId === taskId);
    if (active?.cancelled) return;
    if (active) active.cancelled = true;
    if (typeof entry.adapter.cancel === "function") await entry.adapter.cancel(taskId);
  }
}

module.exports = { AgentRuntimeRegistry, normalizeTaskResult, normalizeUsage };
