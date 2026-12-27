"use strict";

const { execFile, execFileSync, spawn } = require("node:child_process");
const { promisify } = require("node:util");
const { createHash, randomUUID } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { resolveAntigravityExecutable, AntigravityExecutableError } = require("./antigravity-executable.js");
const { AgyRuntimeHealth, isAgyAuthFailure } = require("./agents/integrations/antigravity/runtime-health.js");
const { classifyAntigravityError, detectInteractiveState, probeAgyEndpoints, probeAgyProxy, resolveAgyEnvironment } = require("./agents/integrations/antigravity/runtime-signals.js");
const { AgyRuntimeJobManager } = require("./agents/integrations/antigravity/runtime-job-manager.js");
const { assessToolFreeObservability, validateReviewPackage } = require("./workflow/tool-free-review.js");

const execFileAsync = promisify(execFile);
const VALID_STATUSES = new Set(["SUCCESS", "ERROR", "TIMEOUT", "CANCELLED"]);

async function defaultWarmNetwork(env, options = {}) {
  if (typeof probeAgyEndpoints === "function") return probeAgyEndpoints(env, options);
  return probeAgyProxy(env, options);
}


function normalizeUsage(usage) {
  if (!usage || typeof usage !== "object" || Array.isArray(usage)) return {};
  const normalized = {};
  for (const [key, value] of Object.entries(usage)) {
    if (typeof value === "number" && Number.isFinite(value)) normalized[key] = value;
  }
  return normalized;
}

function lastUserPrompt(messages) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role !== "user") continue;
    if (typeof message.content === "string") return message.content.trim();
    if (Array.isArray(message.content)) {
      return message.content.filter((block) => block && block.type === "text" && typeof block.text === "string")
        .map((block) => block.text).join("\n").trim();
    }
  }
  return "";
}

async function taskkill(pid) {
  if (!pid) return;
  if (process.platform === "win32") {
    try { await execFileAsync("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, timeout: 10_000 }); } catch {}
    return;
  }
  try { process.kill(-pid, "SIGKILL"); } catch { try { process.kill(pid, "SIGKILL"); } catch {} }
}

async function terminateTrackedChild(child, killTree) {
  if (!child || child.exitCode !== null) return;
  const closed = new Promise((resolve) => child.once("close", () => resolve(true)));
  try { child.kill("SIGTERM"); } catch {}
  await killTree(child.pid);
  await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, 1_000))]);
}

function launcherError(message, code = "LAUNCHER_PROTOCOL_ERROR") {
  return { code, message: String(message || "Unknown launcher error") };
}

// The read-only version probe can stall on a Windows cold start. Never retry a task here.
function probeAgyVersion(executable, env, run = execFileSync, fingerprint) {
  // The signed release was checked with --version and ACP initialize at release time.
  // Re-read the executable before matching it. Never infer a version from a path.
  const pin = require("./agents/integrations/antigravity/acp-client");
  if (fingerprint === "sha256:" + pin.FINGERPRINT) return pin.VERSION;
  const read = timeout => run(executable, ["--version"], { env, encoding: "utf8", windowsHide: true, timeout }).trim();
  try { return read(10_000); } catch (error) {
    if (error.code !== "ETIMEDOUT") throw error;
    return read(15_000);
  }
}

function getAntigravityRuntimeIdentity(options = {}) {
  const env = resolveAgyEnvironment(options.env || process.env);
  const resolved = resolveAntigravityExecutable({ registryExecutable: options.registryExecutable, env });
  const fingerprint = `sha256:${createHash("sha256").update(fs.readFileSync(resolved.executable)).digest("hex")}`;
  const version = probeAgyVersion(resolved.executable, env, execFileSync, fingerprint);
  return { executable: resolved.executable, executableSource: resolved.source, version, runtimeVersion: version, runtimeFingerprint: fingerprint, platform: process.platform, commandTool: "none", adapter: "AntigravityProcessAdapter", transport: "direct-process" };
}

class AntigravityProcessAdapter {
  constructor(options = {}) {
    this.launcherPath = path.resolve(options.launcherPath || path.join(__dirname, "..", "tools", "antigravity-win-launcher", "direct-json-launcher.js"));
    this.registry = options.registry || {};
    this.env = resolveAgyEnvironment(options.env || process.env);
    this.outerGraceMs = Number.isInteger(options.outerGraceMs) ? options.outerGraceMs : 5_000;
    this.spawn = options.spawn || spawn;
    this.killTree = options.killTree || taskkill;
    this.runtimeHealth = options.runtimeHealth || new AgyRuntimeHealth({ stateFile: path.join(options.root || process.cwd(), "work", "runtime-health", "antigravity.json") });
    this.runtimeIdentity = null;
    this.identityProvider = options.identityProvider || getAntigravityRuntimeIdentity;
    this.warmNetwork = typeof options.warmNetwork === "function" ? options.warmNetwork : defaultWarmNetwork;
    this.reviewJobManager = options.reviewJobManager || new AgyRuntimeJobManager({ root: options.root || process.cwd(), env: this.env, registryExecutable: this.registry.executable });
    this.activeReviewJobs = new Map();
    this.activeReviewTasks = new Map();
    this.active = new Map();
  }

  healthCheck() {
    try {
      if (!this.runtimeHealth.canDispatch()) return { status: "ERROR", error: launcherError("Antigravity runtime is blocked pending manual authentication", "AGENT_RUNTIME_UNAVAILABLE"), details: { code: "AGENT_RUNTIME_UNAVAILABLE", reason: "AUTH_BLOCKED", runtimeHealth: this.runtimeHealth.snapshot() } };
      if (!fs.existsSync(this.launcherPath)) throw new Error(`Launcher not found: ${this.launcherPath}`);
      const runtime = this.runtimeIdentity || this.identityProvider({ registryExecutable: this.registry.executable, env: this.env });
      this.runtimeIdentity = runtime;
      return { status: "SUCCESS", launcherPath: this.launcherPath, resolvedExecutable: runtime.executable, executableSource: runtime.executableSource, runtime, runtimeHealth: this.runtimeHealth.snapshot() };
    } catch (error) {
      // Fail this check, but leave the next check free to re-probe without a login.
      if (error.code === "ETIMEDOUT") return { status: "ERROR", error: launcherError("AGY version probe timed out", "AGY_VERSION_TIMEOUT") };
      this.runtimeHealth.markUnavailable({ code: error instanceof AntigravityExecutableError ? error.code : "LAUNCHER_PROCESS_ERROR" });
      return { status: "ERROR", error: launcherError(error.message, error instanceof AntigravityExecutableError ? error.code : "LAUNCHER_PROCESS_ERROR") };
    }
  }

  getRuntimeHealth() { return this.runtimeHealth.snapshot(); }

  async probeReadiness(options = {}) {
    if (!this.runtimeHealth.beginRecovery()) return { status: "ERROR", error: launcherError("Readiness probe is allowed only while AUTH_BLOCKED", "AGENT_RUNTIME_UNAVAILABLE"), metadata: { runtimeHealth: this.runtimeHealth.snapshot() } };
    const task = { taskId: `agy-readiness-${randomUUID()}`, prompt: "Return exactly: READY", cwd: options.cwd || process.cwd(), timeoutMs: Number.isInteger(options.timeoutMs) ? options.timeoutMs : 15_000 };
    const result = await this.#runOnce(task, {}, 1);
    const ready = result.status === "SUCCESS" && result.response.trim() === "READY";
    this.runtimeHealth.completeRecovery(ready, result.error);
    return { ...result, status: ready ? "SUCCESS" : "ERROR", error: ready ? null : (result.error || launcherError("Readiness probe did not return READY", "AGY_READINESS_FAILED")), metadata: { ...(result.metadata || {}), runtimeHealth: this.runtimeHealth.snapshot(), readinessProbe: true } };
  }

  async run(task, context = {}) {
    // Qualified filesystem_read is scoped to the Host broker, never this legacy launcher.
    if (task?.executionProfile === "scoped_workspace_read" || task?.executionProfile === "repo_reviewer" || context.requirements?.includes("filesystem_read")) {
      return { status: "ERROR", error: { code: "READ_PRODUCTION_ROUTE_REQUIRED", message: "Use the Host-authorized scoped read integration" } };
    }
    if (!task || typeof task.taskId !== "string" || !task.taskId || typeof task.prompt !== "string" || !task.prompt.trim()) {
      throw new TypeError("task.taskId and a nonempty task.prompt are required");
    }
    if (this.active.has(task.taskId)) throw new Error(`Task already active: ${task.taskId}`);
    if (task.executionProfile === "reviewer_safe") return this.runTask(task, context);
    if (!this.runtimeHealth.markActive()) return this.#runtimeUnavailable(task);
    const maxAttempts = task.metadata?.maxRetries === 0 ? 1 : 2;
    let result;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      result = await this.#runOnce(task, context, attempt);
      const isRetryable = result.status === "ERROR" && (result.error?.code === "AGY_TRANSIENT_NETWORK_ERROR" || result.error?.code === "ELIGIBILITY_TRANSPORT_EOF");
      if (!isRetryable || attempt === maxAttempts) {
        this.#recordRuntimeOutcome(result);
        return result;
      }
    }
    this.#recordRuntimeOutcome(result);
    return result;
  }

  async cancel(taskId) {
    const taskControl = this.activeReviewTasks.get(taskId);
    if (taskControl) {
      if (taskControl.cancelled) return false;
      taskControl.cancelled = true;
      taskControl.cancelReason = "Cancelled by host";
      taskControl.abortController.abort();
      if (typeof taskControl.interruptDelay === "function") {
        taskControl.interruptDelay();
      }
      if (taskControl.currentJobId) {
        await this.reviewJobManager.cancel(taskControl.currentJobId, "Cancelled by host");
      }
      return true;
    }
    const reviewJobId = this.activeReviewJobs.get(taskId);
    if (reviewJobId) return this.reviewJobManager.cancel(reviewJobId, "Cancelled by host");
    const active = this.active.get(taskId);
    if (!active) return false;
    active.cancelled = true;
    await terminateTrackedChild(active.child, this.killTree);
    active.settle({ status: "CANCELLED", error: launcherError("Cancelled by host", "AGY_CANCELLED") });
    return true;
  }

  async runTask(task, context = {}) {
    if (context.requirements?.includes("filesystem_read")) return { status: "ERROR", error: { code: "READ_PRODUCTION_ROUTE_REQUIRED", message: "Use the Host-authorized scoped read integration" } };
    if (task?.executionProfile !== "reviewer_safe") return this.run(task, context);
    const startedAt = Date.now();
    let reviewPackage;
    try { reviewPackage = validateReviewPackage(task.metadata?.reviewPackage); }
    catch (error) { return { ...this.#baseResult(task?.taskId, startedAt), error: launcherError(`Host Review Package required: ${error.message}`, "REVIEW_PACKAGE_INVALID") }; }
    if (!this.runtimeHealth.markActive()) return this.#runtimeUnavailable(task);

    const taskTimeoutMs = Number.isInteger(task.hardDeadlineMs) && task.hardDeadlineMs >= 1_000
      ? task.hardDeadlineMs
      : (Number.isInteger(task.timeoutMs) && task.timeoutMs > 1_000 ? task.timeoutMs : 90_000);
    const deadlineAt = startedAt + taskTimeoutMs;
    const minRetryBudgetMs = Math.min(10_000, Math.max(100, Math.floor(taskTimeoutMs * 0.2)));
    const interAttemptDelayMs = Math.min(1_000, Math.max(10, Math.floor(taskTimeoutMs * 0.1)));
    const cleanupGraceMs = 15_000;

    const taskControl = {
      taskId: task.taskId,
      cancelled: false,
      cancelReason: null,
      currentJobId: null,
      abortController: new AbortController(),
      interruptDelay: null,
    };
    this.activeReviewTasks.set(task.taskId, taskControl);
    let jobId = null;
    try {
      if (taskControl.cancelled) {
        const failure = launcherError("Cancelled by host", "AGY_CANCELLED");
        return { ...this.#baseResult(task.taskId, startedAt), status: "CANCELLED", durationMs: Date.now() - startedAt, error: failure, metadata: { reviewJobId: null, networkPreflight: null, runtimeHealth: this.runtimeHealth.snapshot(), attempts: [] } };
      }
      const network = await this.warmNetwork(this.env, { signal: taskControl.abortController.signal });
      if (taskControl.cancelled || taskControl.abortController.signal.aborted) {
        const failure = launcherError("Cancelled by host", "AGY_CANCELLED");
        return { ...this.#baseResult(task.taskId, startedAt), status: "CANCELLED", durationMs: Date.now() - startedAt, error: failure, metadata: { reviewJobId: null, networkPreflight: network || null, runtimeHealth: this.runtimeHealth.snapshot(), attempts: [] } };
      }
      if (!network || network.ready !== true) {
        const failure = launcherError(`AGY proxy preflight failed: ${network?.code || "AGY_PROXY_PROBE_INVALID"}`, "AGY_PROXY_UNAVAILABLE");
        this.runtimeHealth.markDegraded(failure);
        return { ...this.#baseResult(task.taskId, startedAt), durationMs: Date.now() - startedAt, error: failure, metadata: { reviewJobId: null, networkPreflight: network || null, runtimeHealth: this.runtimeHealth.snapshot() } };
      }
      const attempts = [];
      const maxAttempts = task.metadata?.maxRetries === 0 ? 1 : 2;
      let settled = null;
      let state = null;
      let toolFree = null;
      let valid = false;
      let error = null;
      let noResidualProcesses = false;

      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        if (taskControl.cancelled || taskControl.abortController.signal.aborted) {
          error = launcherError("Cancelled by host", "AGY_CANCELLED");
          break;
        }
        const remainingBudget = deadlineAt - Date.now();
        if (remainingBudget < 1_000) {
          if (attempt === 1) {
            error = launcherError("Execution deadline exhausted before attempt 1", "AGY_TIMEOUT");
          }
          break;
        }
        if (attempt > 1 && remainingBudget < minRetryBudgetMs) {
          break;
        }
        const attemptStartedAt = Date.now();
        const hardDeadlineMs = Math.min(taskTimeoutMs, remainingBudget);
        const started = this.reviewJobManager.start({
          taskId: task.taskId,
          reviewPackage,
          cwd: task.cwd || context.cwd || process.cwd(),
          hardDeadlineMs,
          sessionMode: "fresh",
        });
        jobId = started.jobId;
        taskControl.currentJobId = jobId;
        this.activeReviewJobs.set(task.taskId, jobId);
        settled = await this.reviewJobManager.waitForSettled(jobId, { timeoutMs: hardDeadlineMs + cleanupGraceMs, residualChecks: 3, residualIntervalMs: 1_000 });
        taskControl.currentJobId = null;
        state = settled.snapshot;
        toolFree = assessToolFreeObservability({ mode: "stream-json", eventCount: state.eventCount, toolInvocationEvents: state.toolInvocationEvents });
        const exit = state.exit || {};
        const cleanup = state.cleanup || {};
        const naturalExit = state.lifecycle?.outcome === "NATURAL_EXIT" && exit.exitCode === 0 && !exit.signal
          && (!cleanup.requested || (cleanup.reason === "terminal_result_grace" && cleanup.forced === false && (cleanup.warnings || []).length === 0));
        const guardedHostExit = state.lifecycle?.outcome === "HOST_TERMINATED_AFTER_VALID_RESULT"
          && exit.exitCode === null && exit.signal === "SIGTERM" && cleanup.requested === true
          && cleanup.reason === "terminal_result_grace" && cleanup.forced === false && (cleanup.warnings || []).length === 0;
        noResidualProcesses = Array.isArray(settled.residualInventories) && settled.residualInventories.length > 0
          && settled.residualInventories.every((entry) => Array.isArray(entry.processes) && entry.processes.length === 0);
        valid = state.status === "COMPLETED" && state.lifecycle?.trustedTerminalResult === true
          && Boolean(state.timestamps?.t7TerminalResultEvent) && state.result?.raw?.status === "SUCCESS"
          && state.result?.parsed?.valid === true && toolFree.passed && (state.authEvidence || []).length === 0
          && (naturalExit || guardedHostExit) && Boolean(cleanup.completedAt)
          && settled.settled && !settled.trackedPidResidual && noResidualProcesses;
        const authStatus = (state.authEvidence || []).find((entry) => ["AUTH_REQUIRED", "SESSION_INVALID", "INTERACTIVE_INPUT_REQUIRED", "PERMISSION_REQUIRED"].includes(entry.status))?.status;
        if (valid) {
          error = null;
        } else if (taskControl.cancelled || state.status === "CANCELLED") {
          error = launcherError("Cancelled by host", "AGY_CANCELLED");
        } else if (authStatus) {
          error = launcherError("Explicit AGY authentication evidence observed", `AGY_${authStatus}`);
        } else if (!settled.settled || settled.trackedPidResidual || !noResidualProcesses) {
          error = launcherError("AGY review lifecycle did not settle cleanly", "AGY_CLEANUP_FAILED");
        } else if (state.error) {
          error = state.error;
        } else {
          error = launcherError("AGY review result or exit lifecycle invalid", "AGY_REVIEW_INVALID");
        }

        attempts.push({
          attempt,
          jobId,
          startedAt: state.startedAt || new Date(attemptStartedAt).toISOString(),
          finishedAt: state.timestamps?.t8ProcessExit || state.timestamps?.t9CleanupComplete || new Date().toISOString(),
          status: valid ? "SUCCESS" : (taskControl.cancelled || state.status === "CANCELLED" ? "CANCELLED" : "FAILED"),
          stage: valid ? "completed" : (state.timestamps?.t6FirstModelContentEvent ? "model_generation" : (state.timestamps?.t5FirstParseableStreamEvent ? "stream_parsing" : "eligibility_preflight")),
          errorCode: error?.code || null,
          durationMs: state.durationMs || (Date.now() - attemptStartedAt),
          elapsedMs: Date.now() - startedAt,
          executionDeadlineMs: hardDeadlineMs,
          cleanupGraceMs,
          transport: "HTTP CONNECT / TLS",
          proxy: network?.proxy ? { protocol: network.proxy.protocol, hostname: network.proxy.hostname, port: network.proxy.port } : null,
        });

        if (valid) break;

        const hasModelEvent = Boolean(state.timestamps?.t6FirstModelContentEvent);
        const hasToolEvent = (state.toolInvocationEvents || []).length > 0;
        const hasTerminalResult = Boolean(state.timestamps?.t7TerminalResultEvent) || state.lifecycle?.trustedTerminalResult === true;
        const hasAuthFailure = isAgyAuthFailure(error) || (state.authEvidence || []).length > 0
          || ["AGY_AUTH_REQUIRED", "AGY_SESSION_INVALID", "AGY_INTERACTIVE_INPUT_REQUIRED", "AGY_PERMISSION_REQUIRED", "AGY_AUTH_ERROR", "AGY_PERMISSION_ERROR"].includes(error?.code);
        const hasCleanupFailure = !settled.settled || settled.trackedPidResidual || !noResidualProcesses;
        const isCancelled = taskControl.cancelled || state.status === "CANCELLED" || error?.code === "AGY_CANCELLED";

        if (hasModelEvent || hasToolEvent || hasTerminalResult || hasAuthFailure || hasCleanupFailure || isCancelled) {
          break;
        }

        if (attempt >= maxAttempts) {
          break;
        }

        const isExactEligibilityEof = error?.code === "ELIGIBILITY_TRANSPORT_EOF";
        if (!isExactEligibilityEof) {
          break;
        }

        const remainingBeforeDelay = deadlineAt - Date.now();
        const minDelayAndRetryBudget = interAttemptDelayMs + minRetryBudgetMs;
        if (remainingBeforeDelay < minDelayAndRetryBudget) {
          break;
        }

        // Clean settling between attempts; pause briefly and re-warm proxy connection
        let timer = null;
        await new Promise((resolve) => {
          timer = setTimeout(resolve, interAttemptDelayMs);
          taskControl.interruptDelay = () => {
            clearTimeout(timer);
            resolve();
          };
        });
        taskControl.interruptDelay = null;

        if (taskControl.cancelled || taskControl.abortController.signal.aborted) break;

        const remainingBeforeWarmup = deadlineAt - Date.now();
        if (remainingBeforeWarmup < minRetryBudgetMs) break;

        await this.warmNetwork(this.env, { signal: taskControl.abortController.signal });

        if (taskControl.cancelled || taskControl.abortController.signal.aborted) break;
      }

      const isCancelledFinal = taskControl.cancelled || state?.status === "CANCELLED" || error?.code === "AGY_CANCELLED";
      if (isCancelledFinal) {
        this.runtimeHealth.markSuccess();
      } else if (isAgyAuthFailure(error)) {
        this.runtimeHealth.markAuthBlocked(error);
      } else if (valid) {
        this.runtimeHealth.markSuccess();
      } else {
        this.runtimeHealth.markDegraded(error);
      }

      return {
        ...this.#baseResult(task.taskId, startedAt),
        status: valid ? "SUCCESS" : (isCancelledFinal ? "CANCELLED" : (state?.status === "HARD_TIMEOUT" ? "TIMEOUT" : "ERROR")),
        response: valid ? state.result.response : "",
        usage: state?.result?.raw?.usage || {},
        durationMs: Date.now() - startedAt,
        error: valid ? null : error,
        metadata: {
          reviewJobId: jobId,
          reviewStatus: state?.status || (isCancelledFinal ? "CANCELLED" : "FAILED"),
          reviewParsed: state?.result?.parsed || null,
          toolFree,
          lifecycle: state?.lifecycle || null,
          settled: settled?.settled || false,
          trackedPidResidual: settled?.trackedPidResidual || false,
          noResidualProcesses,
          timestamps: state?.timestamps || null,
          networkPreflight: network,
          runtimeHealth: this.runtimeHealth.snapshot(),
          attempts,
          eligibilityPreflight: {
            attemptsCount: attempts.length,
            recovered: valid && attempts.length > 1,
            finalStatus: valid ? "SUCCESS" : (isCancelledFinal ? "CANCELLED" : "FAILED"),
          },
        },
      };
    } catch (error) {
      const failure = launcherError(error.message, error.code || "AGY_REVIEW_RUNTIME_ERROR");
      if (isAgyAuthFailure(failure)) this.runtimeHealth.markAuthBlocked(failure);
      else this.runtimeHealth.markDegraded(failure);
      return { ...this.#baseResult(task.taskId, startedAt), durationMs: Date.now() - startedAt, error: failure, metadata: { reviewJobId: jobId, runtimeHealth: this.runtimeHealth.snapshot() } };
    } finally {
      this.activeReviewTasks.delete(task.taskId);
      this.activeReviewJobs.delete(task.taskId);
    }
  }

  #runtimeUnavailable(task) {
    return { taskId: task.taskId, agent: "antigravity", status: "ERROR", response: "", conversationId: null, usage: {}, durationMs: 0, exitCode: null, artifacts: [], error: launcherError("Antigravity runtime is AUTH_BLOCKED pending manual login and a successful readiness probe", "AGENT_RUNTIME_UNAVAILABLE"), metadata: { reason: "AUTH_BLOCKED", runtimeHealth: this.runtimeHealth.snapshot() } };
  }

  #recordRuntimeOutcome(result) {
    if (isAgyAuthFailure(result?.error)) this.runtimeHealth.markAuthBlocked(result.error);
    else if (result?.status === "SUCCESS" || result?.status === "CANCELLED") this.runtimeHealth.markSuccess();
    else this.runtimeHealth.markDegraded(result?.error);
  }

  #baseResult(taskId, started) {
    return { taskId, agent: "antigravity", status: "ERROR", response: "", conversationId: null, usage: {}, durationMs: Date.now() - started, exitCode: null, artifacts: [], error: null };
  }

  #runOnce(task, context, attempt) {
    const started = Date.now();
    let resolved;
    try {
      resolved = resolveAntigravityExecutable({ registryExecutable: this.registry.executable, env: this.env });
    } catch (error) {
      const result = this.#baseResult(task.taskId, started);
      result.error = launcherError(error.message, error instanceof AntigravityExecutableError ? error.code : "AGY_EXECUTABLE_NOT_FOUND");
      return Promise.resolve(result);
    }
    if (!fs.existsSync(this.launcherPath)) {
      const result = this.#baseResult(task.taskId, started);
      result.error = launcherError(`Launcher not found: ${this.launcherPath}`, "LAUNCHER_PROCESS_ERROR");
      return Promise.resolve(result);
    }
    const cwd = path.resolve(task.cwd || context.cwd || process.cwd());
    const timeoutMs = Number.isInteger(task.timeoutMs) && task.timeoutMs >= 1_000 ? task.timeoutMs : 30_000;
    const request = { id: task.taskId, prompt: task.prompt, cwd, timeoutMs };
    if (typeof task.model === "string" && task.model) request.model = task.model;
    if (typeof task.effort === "string" && task.effort) request.effort = task.effort;
    if (task.toolFreeReview === true || task.executionProfile === "reviewer_safe") {
      request.toolFreeReview = true;
      request.jsonSchema = task.jsonSchema;
    }

    return new Promise((resolve) => {
      let child;
      try {
        child = this.spawn(process.execPath, [this.launcherPath], {
          cwd,
          env: { ...this.env, AGY_PATH: resolved.executable },
          shell: false,
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
        });
      } catch (error) {
        const result = this.#baseResult(task.taskId, started);
        result.error = launcherError(error.message, "LAUNCHER_PROCESS_ERROR");
        resolve(result);
        return;
      }

      let stdout = "";
      let stderr = "";
      let settled = false;
      const active = { child, cancelled: false, timedOut: false, settle: undefined };
      const settle = (override = {}) => {
        if (settled) return;
        settled = true;
        clearTimeout(outerWatchdog);
        this.active.delete(task.taskId);
        const result = { ...this.#baseResult(task.taskId, started), ...override };
        result.durationMs = Date.now() - started;
        result.attempt = attempt;
        resolve(result);
      };
      active.settle = settle;
      this.active.set(task.taskId, active);
      const outerWatchdog = setTimeout(async () => {
        active.timedOut = true;
        await terminateTrackedChild(child, this.killTree);
        settle({ status: "TIMEOUT", error: launcherError(`Host watchdog exceeded ${timeoutMs + this.outerGraceMs}ms`, "AGY_TIMEOUT") });
      }, timeoutMs + this.outerGraceMs);

      child.stdout?.setEncoding("utf8");
      child.stderr?.setEncoding("utf8");
      child.stdout?.on("data", (chunk) => { stdout += chunk; });
      child.stderr?.on("data", (chunk) => { stderr += chunk; });
      child.once("error", (error) => settle({ error: launcherError(error.message, "LAUNCHER_PROCESS_ERROR") }));
      child.once("close", (exitCode) => {
        if (settled) return;
        if (active.timedOut) { settle({ status: "TIMEOUT", error: launcherError(`Host watchdog exceeded ${timeoutMs + this.outerGraceMs}ms`, "AGY_TIMEOUT") }); return; }
        if (active.cancelled) { settle({ status: "CANCELLED", error: launcherError("Cancelled by host", "AGY_CANCELLED") }); return; }
        if (exitCode !== 0) { settle({ exitCode, error: launcherError(stderr.trim() || `Launcher exited with code ${exitCode}`, "LAUNCHER_PROCESS_ERROR") }); return; }
        const line = stdout.trim();
        if (!line) { settle({ exitCode, error: launcherError("Launcher emitted empty stdout") }); return; }
        let payload;
        try { payload = JSON.parse(line); } catch (error) { settle({ exitCode, error: launcherError(`Invalid launcher JSON: ${error.message}`) }); return; }
        if (!VALID_STATUSES.has(payload.status)) { settle({ exitCode, error: launcherError(`Invalid launcher status: ${payload.status}`) }); return; }
        const error = payload.error ? launcherError(payload.error, classifyAntigravityError(payload.error, payload.status)) : null;
        settle({ status: payload.status, response: typeof payload.response === "string" ? payload.response : "", conversationId: typeof payload.conversationId === "string" && payload.conversationId ? payload.conversationId : null, usage: normalizeUsage(payload.usage), durationMs: Number.isFinite(payload.durationMs) ? payload.durationMs : Date.now() - started, exitCode: Number.isInteger(payload.exitCode) ? payload.exitCode : null, error, observability: payload.observability || null });
      });
      child.stdin?.on("error", () => {});
      child.stdin?.end(`${JSON.stringify(request)}\n`);
    });
  }
}

function createOmaAdapter(processAdapter, defaults = {}) {
  if (!processAdapter || typeof processAdapter.run !== "function") throw new TypeError("A process adapter is required");
  return {
    name: "antigravity",
    async chat(messages, options) {
      const taskId = `oma-${randomUUID()}`;
      const onAbort = () => { void processAdapter.cancel(taskId); };
      options.abortSignal?.addEventListener("abort", onAbort, { once: true });
      try {
        // OMA requires a model label for its own agent configuration, but that
        // label is not evidence of an equivalent `agy --model` value. Forward a
        // CLI model only when this Host integration explicitly configures one.
        const result = await processAdapter.run({ taskId, prompt: lastUserPrompt(messages), cwd: defaults.cwd, timeoutMs: defaults.timeoutMs, model: defaults.model, effort: defaults.effort });
        if (result.status !== "SUCCESS") {
          const error = new Error(result.error?.message || `Antigravity task failed: ${result.status}`);
          error.code = result.error?.code || "UNKNOWN_AGY_ERROR";
          throw error;
        }
        return { id: result.conversationId || taskId, content: [{ type: "text", text: result.response }], model: options.model, stop_reason: "end_turn", usage: { input_tokens: result.usage.input_tokens || 0, output_tokens: result.usage.output_tokens || 0 } };
      } finally { options.abortSignal?.removeEventListener("abort", onAbort); }
    },
    async *stream(messages, options) {
      const response = await this.chat(messages, options);
      const text = response.content[0]?.text || "";
      if (text) yield { type: "text", data: text };
      yield { type: "done", data: response };
    },
  };
}

module.exports = { AntigravityProcessAdapter, classifyAntigravityError, createOmaAdapter, defaultWarmNetwork, getAntigravityRuntimeIdentity, probeAgyVersion, normalizeUsage, taskkill };
