"use strict";

const { makeReviewPrompt, parseReviewResponse } = require("../../../workflow/tool-free-review.js");
const { restrictedArgs, workspaceArgs, eventKind } = require("../../../../scripts/lib/codex-restricted-launch.js");
const { HOST_BRIDGE_DISPATCH } = require("../../capability/bridge-dispatch.js");
const { deliverWorkspace } = require("./workspace-delivery.js");
const { runNodeSuite } = require("./test-execution.js");
const { testContractScopeAllowed } = require("../../../execution/workspace-contract.js");

const { execFileSync, execFile, spawn } = require("node:child_process");
const { createHash } = require("node:crypto");
const { promisify } = require("node:util");
const fs = require("node:fs");
const path = require("node:path");
const { codexManifest } = require("./manifest.js");
const { OwnedProcessSupervisor } = require("../../../execution/owned-process-supervisor.js");

const execFileAsync = promisify(execFile);
const VALID_STATUSES = new Set(["SUCCESS", "ERROR", "TIMEOUT", "CANCELLED"]);

function resolveExecutable(executable = "codex", env = process.env) {
  const pathValue = env.PATH || env.Path || "";
  const candidates = path.isAbsolute(executable)
    ? [executable]
    : pathValue.split(path.delimiter).filter(Boolean).flatMap((directory) => process.platform === "win32" ? [path.join(directory, executable.toLowerCase().endsWith(".exe") ? executable : executable + ".exe")] : [path.join(directory, executable)]);
  const found = candidates.find((candidate) => fs.existsSync(candidate));
  if (!found) {
    const error = new Error(`Codex executable not found: ${executable}`);
    error.code = "CODEX_EXECUTABLE_NOT_FOUND";
    throw error;
  }
  return found;
}

function runtimeIdentity(options = {}) {
  const executable = resolveExecutable(options.executable || "codex", options.env || process.env);
  const version = execFileSync(executable, ["--version"], { encoding: "utf8", windowsHide: true, timeout: 10_000, env: options.env || process.env }).trim();
  if (!version) throw new Error("Codex version command returned an empty response");
  const runtimeFingerprint = `sha256:${createHash("sha256").update(fs.readFileSync(executable)).digest("hex")}`;
  return { executable, version, runtimeFingerprint, platform: process.platform, commandTool: "codex exec", adapter: "CodexProcessAdapter", transport: "process" };
}

function normalizeUsage(usage) {
  if (!usage || typeof usage !== "object") return null;
  const input = Number(usage.input_tokens);
  const output = Number(usage.output_tokens);
  return Number.isFinite(input) && Number.isFinite(output) ? { input_tokens: input, output_tokens: output } : null;
}

function insideWorkspace(cwd, candidate) {
  if (typeof candidate !== "string" || !candidate) return null;
  const root = path.resolve(cwd);
  const target = path.resolve(candidate);
  return target === root || target.startsWith(`${root}${path.sep}`) ? target : null;
}

async function terminateTree(pid) {
  if (!pid) return;
  if (process.platform === "win32") {
    try { await execFileAsync("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, timeout: 10_000 }); }
    catch (cause) {
      // A naturally exited root is harmless; a still-live root is not cleanup.
      try { process.kill(pid, 0); } catch (probe) { if (probe.code === "ESRCH") return; throw cause; }
      throw cause;
    }
    return;
  }
  try { process.kill(-pid, "SIGKILL"); } catch { try { process.kill(pid, "SIGKILL"); } catch (cause) { if (cause.code !== "ESRCH") throw cause; } }
}

function parseEvents(stdout) {
  let threadId = null;
  let output = "";
  let usage = null;
  const events = [];
  for (const line of String(stdout || "").split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const event = JSON.parse(line);
      events.push(event);
      if (event.type === "thread.started" && typeof event.thread_id === "string") threadId = event.thread_id;
      if (event.type === "item.completed" && event.item?.type === "agent_message" && typeof event.item.text === "string") output = event.item.text;
      if (event.type === "turn.completed") usage = normalizeUsage(event.usage);
    } catch {}
  }
  return { threadId, output, usage, events };
}

class CodexProcessAdapter {
  constructor(options = {}) {
    this.executable = options.executable || "codex";
    this.env = options.env || process.env;
    this.spawn = options.spawn || spawn;
    this.killTree = options.killTree || terminateTree;
    this.supervisorFactory = options.supervisorFactory || ((cwd) => process.platform === "win32" ? new OwnedProcessSupervisor(cwd, { kill: this.killTree }) : null);
    this.active = new Map();
  }

  async healthCheck() {
    if ([...this.active.values()].some(task => task.cleanupFailed)) return { ok: false, details: { code: "CODEX_CLEANUP_FAILED", message: "A tracked child requires cleanup before further work" } };
    try {
      const runtime = runtimeIdentity({ executable: this.executable, env: this.env });
      return { ok: true, agentId: codexManifest.agentId, transport: codexManifest.runtime.type, runtimeVersion: runtime.version, runtimeFingerprint: runtime.runtimeFingerprint, runtime: { agentId: codexManifest.agentId, version: runtime.version, fingerprint: runtime.runtimeFingerprint, platform: runtime.platform, commandTool: runtime.commandTool, bindingStatus: "VALID" }, details: { executable: runtime.executable } };
    } catch (cause) {
      return { ok: false, agentId: codexManifest.agentId, transport: codexManifest.runtime.type, runtimeVersion: null, details: { code: cause?.code || "CODEX_RUNTIME_UNAVAILABLE", message: cause?.message || String(cause) } };
    }
  }

  async getRuntimeVersion() { return (await this.healthCheck()).runtimeVersion; }
  get supportsTestContract() { return process.platform === "win32"; }

  async runTask(task = {}, context = {}) {
    if (task.metadata?.testContract || context.requirements?.includes("test_execution")) {
      if (!task.metadata?.testContract) return this.#result(task, context, "ERROR", { code: "TEST_CONTRACT_REQUIRED", message: "An explicit test suite is required" });
      if (!context[HOST_BRIDGE_DISPATCH] ||
          !testContractScopeAllowed({ role: task.metadata?.role, requirements: context.requirements,
            workerContract: task.metadata?.workerContract, executionProfile: task.executionProfile }) ||
          task.metadata?.resolvedExecutionProfile || task.metadata?.reviewPackage) {
        return this.#result(task, context, "ERROR", { code: "CODEX_TEST_SCOPE_REQUIRED", message: "A Host-admitted read-only test contract is required" });
      }
      try { return await runNodeSuite(task, payload => this.#run(payload, { ...context, cwd: payload.cwd })); }
      catch (cause) {
        const error = { code: cause.code || "CODEX_TEST_EXECUTION_FAILED", message: cause.message };
        return cause.workerReceipt ? { ...cause.workerReceipt, status: "ERROR", error, artifacts: [] }
          : this.#result(task, context, "ERROR", error);
      }
    }
    if (context[HOST_BRIDGE_DISPATCH] && task.metadata?.workerContract) {
      try { return await deliverWorkspace(task, context, (payload, request) => this.#run(payload, request)); }
      catch (cause) {
        const error = { code: cause.code || "WORKSPACE_DELIVERY_FAILED", message: cause.message };
        return cause.workerReceipt ? { ...cause.workerReceipt, status: "ERROR", error, artifacts: [] }
          : this.#result(task, context, "ERROR", error);
      }
    }
    return this.#run(task, context);
  }

  async #run(task, context) {
    if ([...this.active.values()].some(active => active.cleanupFailed)) return this.#result(task, context, "ERROR", { code: "CODEX_CLEANUP_FAILED", message: "Prior child cleanup must succeed before another task" });
    if (!task.taskId || typeof task.prompt !== "string" || !task.prompt.trim()) return this.#result(task, context, "ERROR", { code: "INVALID_TASK", message: "taskId and non-empty prompt are required" });
    const cwd = path.resolve(task.cwd || context.cwd || "");
    if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) return this.#result(task, context, "ERROR", { code: "INVALID_WORKSPACE", message: "Task cwd must be an existing directory" });
    if (this.active.has(task.taskId)) return this.#result(task, context, "ERROR", { code: "DUPLICATE_TASK", message: "Task is already active" });
    const startedAt = Date.now();
    const timeoutMs = Number.isFinite(task.timeoutMs) && task.timeoutMs > 0 ? task.timeoutMs : 30_000;
    let executable;
    try { executable = resolveExecutable(this.executable, this.env); } catch (cause) { return this.#result(task, context, "ERROR", { code: cause.code || "CODEX_EXECUTABLE_NOT_FOUND", message: cause.message }, startedAt); }
    const resolvedProfile = typeof task.executionProfile === "string"
      && task.metadata?.resolvedExecutionProfile?.id === task.executionProfile
      ? task.metadata.resolvedExecutionProfile : null;
    const permissions = (resolvedProfile || task.executionProfile)?.permissions || {};
    const writeAllowed = permissions.write === true || permissions.filesystem === "workspace-write";
    const boundedReview = task.metadata?.role === "reviewer" && Boolean(task.metadata?.reviewPackage);
    const textOnly = context[HOST_BRIDGE_DISPATCH] && !writeAllowed && !(context.requirements || []).some(name => ["filesystem_read", "filesystem_write", "coding", "command", "test_execution", "repo_analysis"].includes(name));
    let args = ["exec", "--json", "--ephemeral", "--ignore-user-config", "--ignore-rules", "--skip-git-repo-check"];
    const preferredModel = typeof this.env.OMA_CODEX_MODEL === "string" ? this.env.OMA_CODEX_MODEL.trim() : "";
    const preferredEffort = typeof this.env.OMA_CODEX_REASONING_EFFORT === "string" ? this.env.OMA_CODEX_REASONING_EFFORT.trim() : "";
    if (preferredModel) args.push("-m", preferredModel);
    if (preferredEffort) args.push("-c", `model_reasoning_effort=${JSON.stringify(preferredEffort)}`);
    // Preserve the approved Windows sandbox backend explicitly without loading
    // unrelated user configuration. Task read/write scope is still set below.
    if (process.platform === "win32") args.push("-c", 'windows.sandbox="elevated"');
    // Codex CLI deliberately rejects --sandbox and --approve-for-me together.
    // The latter is its documented workspace-write automation mode; read-only
    // tasks keep the explicit read-only sandbox.
    if (writeAllowed) args.push("--approve-for-me"); else args.push("-s", "read-only");
    args.push("-C", cwd);
    const outputSchema = insideWorkspace(cwd, task.metadata?.outputSchemaPath);
    if (outputSchema && fs.existsSync(outputSchema) && fs.statSync(outputSchema).isFile()) args.push("--output-schema", outputSchema);
    if (boundedReview) {
      if (writeAllowed) return this.#result(task, context, "ERROR", { code: "REVIEW_WRITE_DENIED", message: "Bounded review requires a read-only task" }, startedAt);
      try { args.push(makeReviewPrompt(task.metadata.reviewPackage)); args = restrictedArgs(args); }
      catch (error) { return this.#result(task, context, "ERROR", { code: "REVIEW_PACKAGE_INVALID", message: error.message }, startedAt); }
    } else {
      args.push(task.prompt);
      if (textOnly) args = restrictedArgs(args);
      else if (context[HOST_BRIDGE_DISPATCH]) args = workspaceArgs(args);
    }
    return new Promise((resolve) => {
      let child;
      let watchdog = null;
      let stdout = "";
      let stderr = "";
      let settled = false;
      let stopPromise = null;
      let stopping = false;
      let exitSignal = null;
      let observedExitCode = null;
      let supervisor = null;
      let cleanup = null;
      const finish = async (status, error = null) => {
        if (settled) return;
        settled = true;
        if (watchdog) clearTimeout(watchdog);
        if (supervisor) {
          try { cleanup = await supervisor.cleanup(); }
          catch { cleanup = { complete: false, errors: ["PROCESS_SUPERVISION_FAILED"] }; }
          if (!cleanup.complete) { error = { code: "CODEX_CLEANUP_FAILED", message: "Owned process cleanup could not be verified", requestedStatus: status }; status = "ERROR"; }
        }
        if (error?.code === "CODEX_CLEANUP_FAILED") {
          this.active.set(task.taskId, { child, supervisor, cleanupFailed: true, cancelled: false });
        } else this.active.delete(task.taskId);
        const parsed = parseEvents(stdout);
        resolve(this.#result(task, context, status, error, startedAt, { ...parsed, cleanup, stderr, exitCode: observedExitCode ?? child?.exitCode ?? null, exitSignal, cwd, sandbox: writeAllowed ? "workspace-write" : "read-only" }));
      };
      const stop = (status, error) => {
        if (stopping || settled) return stopPromise;
        stopping = true;
        if (watchdog) clearTimeout(watchdog);
        stopPromise = (async () => {
          // Windows supervisor first captures identity, then revalidates each PID
          // before termination. An immediate cancel must not race the first census.
          try { if (!supervisor) await this.killTree(child.pid); await finish(status, error); }
          catch (cause) { await finish("ERROR", { code: "CODEX_CLEANUP_FAILED", message: cause.message || String(cause), requestedStatus: status }); }
        })();
        return stopPromise;
      };
      try {
        child = this.spawn(executable, args, { cwd, env: { ...this.env, OMA_WORKER_MODE: "1" }, shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
      } catch (cause) { void finish("ERROR", { code: "CODEX_LAUNCH_ERROR", message: cause.message || String(cause) }); return; }
      watchdog = setTimeout(() => { void stop("TIMEOUT", { code: "CODEX_TIMEOUT", message: `Codex Worker exceeded ${timeoutMs} ms` }); }, timeoutMs);
      this.active.set(task.taskId, { child, stop, cancelled: false });
      try { supervisor = this.supervisorFactory(cwd); supervisor?.start(child); }
      catch { void stop("ERROR", { code: "CODEX_CLEANUP_FAILED", message: "Process supervision could not start" }); }
      child.stdout?.setEncoding("utf8"); child.stderr?.setEncoding("utf8");
      child.stdout?.on("data", (chunk) => { stdout += chunk; });
      child.stderr?.on("data", (chunk) => { stderr += chunk; });
      child.once("error", (cause) => { if (!stopping) void finish("ERROR", { code: "CODEX_LAUNCH_ERROR", message: cause.message || String(cause) }); });
      child.once("close", (exitCode, signal) => {
        observedExitCode = exitCode; exitSignal = signal || null;
        if (settled || stopping) return;
        if (exitCode !== 0) { void finish("ERROR", { code: "CODEX_PROCESS_ERROR", message: stderr.trim() || `Codex exited with ${exitCode}` }); return; }
        const parsed = parseEvents(stdout);
        if (parsed.events.some(event => event.type === "turn.failed" || event.type === "error")) {
          void finish("ERROR", { code: "CODEX_TURN_FAILED", message: "Codex emitted an error or failed turn" }); return;
        }
        if (!parsed.events.some(event => event.type === "turn.completed") || !parsed.output.trim()) {
          void finish("ERROR", { code: "CODEX_TERMINAL_RESULT_MISSING", message: "Exit zero requires a completed turn and a non-empty final message" }); return;
        }
        if ((boundedReview || textOnly) && parsed.events.some(event => eventKind(event) === "unexpected")) {
          void finish("ERROR", { code: boundedReview ? "REVIEW_UNEXPECTED_EVENT" : "TEXT_TASK_UNEXPECTED_EVENT", message: "Tool-disabled task emitted an unexpected runtime event" }); return;
        }
        if (boundedReview) {
          const review = parseReviewResponse(parsed.output);
          if (!review.valid) { void finish("ERROR", { code: "REVIEW_SCHEMA_INVALID", message: review.errors.join(", ") }); return; }
        }
        void finish("SUCCESS");
      });
    });
  }

  async cancel(taskId) {
    const active = this.active.get(taskId);
    if (!active || active.cancelled) return false;
    if (active.cleanupFailed) {
      try {
        if (active.supervisor) { const cleanup = await active.supervisor.cleanup(); if (!cleanup.complete) return false; }
        else await this.killTree(active.child.pid);
        this.active.delete(taskId); return true;
      }
      catch { return false; }
    }
    active.cancelled = true;
    await active.stop("CANCELLED", { code: "CODEX_CANCELLED", message: "Cancelled by host" });
    return true;
  }

  #result(task, context, status, error = null, startedAt = Date.now(), details = {}) {
    const valid = VALID_STATUSES.has(status) ? status : "ERROR";
    return {
      status: valid,
      output: details.output || "",
      artifacts: [],
      usage: details.usage || null,
      durationMs: Date.now() - startedAt,
      error,
      metadata: { sourceTaskId: context.taskId || null, runtimeThreadId: details.threadId || null, exitCode: details.exitCode ?? null, exitSignal: details.exitSignal || null, cwd: details.cwd || null, sandbox: details.sandbox || null, events: details.events || [], stderr: details.stderr || "", cleanup: details.cleanup || null },
    };
  }
}

module.exports = { CodexProcessAdapter, insideWorkspace, normalizeUsage, parseEvents, resolveExecutable, runtimeIdentity, terminateTree };
