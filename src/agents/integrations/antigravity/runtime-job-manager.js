"use strict";

const { execFile, spawn } = require("node:child_process");
const { promisify } = require("node:util");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { resolveAntigravityExecutable } = require("../../../antigravity-executable.js");
const { makeReviewPrompt, parseReviewResponse, validateReviewPackage } = require("../../../workflow/tool-free-review.js");
const { snapshotAuthEnvironment } = require("./auth-environment.js");
const { classifyAntigravityError, detectInteractiveState, parseAgyError, redactDiagnosticText, redactDiagnosticValue, resolveAgyEnvironment } = require("./runtime-signals.js");
const { listAgyProcesses } = require("./state-metadata.js");

const execFileAsync = promisify(execFile);
const INTERACTIVE_TERMINAL = new Set(["AUTH_REQUIRED", "SESSION_INVALID", "INTERACTIVE_INPUT_REQUIRED", "PERMISSION_REQUIRED"]);
const TERMINAL = new Set(["COMPLETED", "FAILED", "CANCELLED", "HARD_TIMEOUT", ...INTERACTIVE_TERMINAL]);

function clone(value) { return JSON.parse(JSON.stringify(value)); }
function iso() { return new Date().toISOString(); }
function mkdir(destination) { fs.mkdirSync(destination, { recursive: true }); }
function writeJson(destination, value) { fs.writeFileSync(destination, `${JSON.stringify(value, null, 2)}\n`, "utf8"); }
function appendJsonl(destination, value) { fs.appendFileSync(destination, `${JSON.stringify(value)}\n`, "utf8"); }
function elapsed(from, to) { return from && to ? Date.parse(to) - Date.parse(from) : null; }
function timingBreakdown(timestamps) {
  return {
    spawnLatencyMs: elapsed(timestamps.t1SpawnRequested, timestamps.t2ChildSpawned),
    firstStderrMs: elapsed(timestamps.t0JobCreated, timestamps.t3FirstStderrByte),
    firstStdoutMs: elapsed(timestamps.t0JobCreated, timestamps.t4FirstStdoutByte),
    firstParseableEventMs: elapsed(timestamps.t0JobCreated, timestamps.t5FirstParseableStreamEvent),
    firstModelEventMs: elapsed(timestamps.t0JobCreated, timestamps.t6FirstModelContentEvent),
    terminalResultMs: elapsed(timestamps.t0JobCreated, timestamps.t7TerminalResultEvent),
    processExitMs: elapsed(timestamps.t0JobCreated, timestamps.t8ProcessExit),
    cleanupCompleteMs: elapsed(timestamps.t0JobCreated, timestamps.t9CleanupComplete),
    spawnToFirstByteMs: elapsed(timestamps.t2ChildSpawned, timestamps.t4FirstStdoutByte),
    firstByteToParseableEventMs: elapsed(timestamps.t4FirstStdoutByte, timestamps.t5FirstParseableStreamEvent),
    firstEventToTerminalResultMs: elapsed(timestamps.t5FirstParseableStreamEvent, timestamps.t7TerminalResultEvent),
    terminalResultToProcessExitMs: elapsed(timestamps.t7TerminalResultEvent, timestamps.t8ProcessExit),
  };
}

function isToolInvocation(event) {
  if (isTerminalOutputEvent(event)) return false;
  const type = String(event?.event || event?.step_update?.step_type || "").toLowerCase();
  if (/tool|command|permission|browser|mcp|file|shell/.test(type)) return true;
  const step = event?.step_update;
  return Boolean(step && typeof step === "object" && Object.keys(step).some((key) => /tool|command|permission|browser|mcp|file|shell/i.test(key)));
}

function isTerminalOutputEvent(event) {
  const step = event?.event === "step_update" ? event.step_update : null;
  return step?.step_type === "tool" && step?.tool_name === "finish"
    && step?.tool_info?.name === "finish" && step.tool_info.parameters
    && typeof step.tool_info.parameters === "object" && !Array.isArray(step.tool_info.parameters)
    && !step.tool_info.output && !step.tool_info.error;
}

async function defaultInspectProcess(pid) {
  if (process.platform !== "win32" || !pid) return null;
  const command = `$p = Get-CimInstance Win32_Process -Filter 'ProcessId = ${Number(pid)}'; if ($null -eq $p) { exit 3 }; [pscustomobject]@{ pid = $p.ProcessId; parentPid = $p.ParentProcessId; creationDate = $p.CreationDate.ToUniversalTime().ToString('o') } | ConvertTo-Json -Compress`;
  try {
    const { stdout } = await execFileAsync("powershell.exe", ["-NoProfile", "-Command", command], { windowsHide: true, timeout: 5_000 });
    const value = JSON.parse(stdout.trim());
    return { pid: Number(value.pid), parentPid: Number(value.parentPid), creationDate: String(value.creationDate) };
  } catch { return null; }
}

async function defaultForceKillTree(pid) {
  if (!pid) return;
  if (process.platform === "win32") {
    try { await execFileAsync("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, timeout: 10_000 }); } catch {}
    return;
  }
  try { process.kill(-pid, "SIGKILL"); } catch { try { process.kill(pid, "SIGKILL"); } catch {} }
}

class AgyRuntimeJobManager {
  constructor(options = {}) {
    this.root = path.resolve(options.root || process.cwd());
    this.workRoot = path.resolve(options.workRoot || path.join(this.root, "work", "agy-jobs"));
    this.registryExecutable = options.registryExecutable;
    this.env = resolveAgyEnvironment(options.env || process.env);
    this.resolveExecutable = options.resolveExecutable || ((resolveOptions) => resolveAntigravityExecutable(resolveOptions));
    this.spawn = options.spawn || spawn;
    this.inspectProcess = options.inspectProcess || defaultInspectProcess;
    this.forceKillTree = options.forceKillTree || defaultForceKillTree;
    this.listAgyProcesses = options.listAgyProcesses || listAgyProcesses;
    this.cleanupGraceMs = Number.isInteger(options.cleanupGraceMs) ? options.cleanupGraceMs : 1_000;
    this.resultCleanupGraceMs = Number.isInteger(options.resultCleanupGraceMs) ? options.resultCleanupGraceMs : 2_000;
    this.jobs = new Map();
  }

  start({ taskId, reviewPackage, prompt, diagnostics = false, invocationArgs = [], sessionMode = "fresh", cwd, hardDeadlineMs = 90_000, id } = {}) {
    if (typeof taskId !== "string" || !taskId.trim()) throw new TypeError("taskId is required");
    if (!Number.isInteger(hardDeadlineMs) || hardDeadlineMs < 1_000) throw new RangeError("hardDeadlineMs must be at least 1000");
    const hasReviewPackage = reviewPackage !== undefined;
    if (!hasReviewPackage && (typeof prompt !== "string" || !prompt.trim())) throw new TypeError("reviewPackage or a non-empty diagnostic prompt is required");
    if (!Array.isArray(invocationArgs) || !invocationArgs.every((value) => typeof value === "string" && value)) throw new TypeError("invocationArgs must be an array of non-empty strings");
    const safePackage = hasReviewPackage ? validateReviewPackage(reviewPackage) : null;
    const jobId = id || `agy-review-${new Date().toISOString().replace(/[:.]/g, "-")}-${crypto.randomUUID().slice(0, 8)}`;
    if (this.jobs.has(jobId) || fs.existsSync(path.join(this.workRoot, jobId, "job.json"))) throw new Error(`Job already exists: ${jobId}`);
    const jobDir = path.join(this.workRoot, jobId);
    mkdir(jobDir);
    const state = {
      jobId, taskId, status: "RUNNING", startedAt: iso(), hardDeadlineMs, workload: hasReviewPackage ? "bounded_review" : "diagnostic", diagnostics: diagnostics === true, sessionMode,
      cwd: path.resolve(cwd || this.root), eventCount: 0, toolInvocationEvents: [], terminalChannelEvents: [],
      milestones: { spawnedAt: null, firstEventAt: null, firstModelEventAt: null, terminalResultAt: null, processExitedAt: null },
      timestamps: { t0JobCreated: null, t1SpawnRequested: null, t2ChildSpawned: null, t3FirstStderrByte: null, t4FirstStdoutByte: null, t5FirstParseableStreamEvent: null, t6FirstModelContentEvent: null, t7TerminalResultEvent: null, t8ProcessExit: null, t9CleanupComplete: null },
      cleanup: { requested: false, gracefulAttempted: false, forced: false, pidIdentityVerified: false, warnings: [] },
      lifecycle: { outcome: null, trustedTerminalResult: false },
      error: null, result: null, stderrBytes: 0, authObservation: "AUTH_UNKNOWN", substate: "ACTIVE", authEvidence: [],
    };
    state.timestamps.t0JobCreated = state.startedAt;
    state.promptBytes = Buffer.byteLength(hasReviewPackage ? makeReviewPrompt(safePackage) : prompt, "utf8");
    state.reviewPackageBytes = safePackage ? Buffer.byteLength(JSON.stringify(safePackage), "utf8") : null;
    const runtime = { state, jobDir, child: null, processIdentity: null, identityPromise: null, hardTimer: null, resultTimer: null, stdoutRemainder: "", childClosed: false, pendingTerminalStatus: null, isReview: hasReviewPackage, invocationArgs };
    this.jobs.set(jobId, runtime);
    if (safePackage) writeJson(path.join(jobDir, "review-package.json"), safePackage);
    this.#persist(runtime);
    this.#launch(runtime, hasReviewPackage ? makeReviewPrompt(safePackage) : prompt);
    return this.observe(jobId);
  }

  startDiagnostic(options = {}) { return this.start({ ...options, diagnostics: true }); }

  observe(jobId) {
    const runtime = this.jobs.get(jobId);
    if (runtime) return clone(runtime.state);
    const file = path.join(this.workRoot, String(jobId), "job.json");
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, "utf8"));
  }

  async wait(jobId, softWaitMs = 20_000) {
    if (!Number.isInteger(softWaitMs) || softWaitMs < 0) throw new RangeError("softWaitMs must be a non-negative integer");
    const first = this.observe(jobId);
    if (!first) throw new Error(`Unknown job: ${jobId}`);
    if (TERMINAL.has(first.status)) return first;
    return new Promise((resolve) => {
      const poll = setInterval(() => {
        const snapshot = this.observe(jobId);
        if (snapshot && TERMINAL.has(snapshot.status)) { clearInterval(poll); clearTimeout(timer); resolve(snapshot); }
      }, 20);
      const timer = setTimeout(() => { clearInterval(poll); resolve(this.observe(jobId)); }, softWaitMs);
    });
  }

  async waitForSettled(jobId, options = {}) {
    const residualChecks = Number.isInteger(options.residualChecks) ? options.residualChecks : 2;
    const residualIntervalMs = Number.isInteger(options.residualIntervalMs) ? options.residualIntervalMs : 300;
    const initial = this.observe(jobId); if (!initial) throw new Error(`Unknown job: ${jobId}`);
    // This is a lifecycle-observation limit, not a second AGY execution deadline.
    // A job must remain observable through its configured hard deadline, then have
    // enough time to persist process-exit and cleanup evidence before a serial
    // caller is allowed to consider it safe to release the next slot.
    const timeoutMs = Number.isInteger(options.timeoutMs) ? options.timeoutMs : initial.hardDeadlineMs + 15_000;
    const deadline = Date.now() + timeoutMs;
    let snapshot = initial;
    while (Date.now() <= deadline) {
      snapshot = this.observe(jobId);
      const lifecycleComplete = TERMINAL.has(snapshot.status) && snapshot.timestamps?.t8ProcessExit && snapshot.timestamps?.t9CleanupComplete;
      if (lifecycleComplete) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const inventories = [];
    for (let index = 0; index < residualChecks; index += 1) {
      const processes = await this.listAgyProcesses();
      inventories.push({ at: iso(), processes, trackedPidPresent: processes.some((processInfo) => processInfo.pid === snapshot.pid) });
      // Preserve identities, not just counts, for unrelated/updater attribution.
      writeJson(path.join(this.jobs.get(jobId).jobDir, "residual-inventories.json"), inventories);
      if (index + 1 < residualChecks) await new Promise((resolve) => setTimeout(resolve, residualIntervalMs));
    }
    return { snapshot: this.observe(jobId), settled: Boolean(this.observe(jobId)?.timestamps?.t8ProcessExit && this.observe(jobId)?.timestamps?.t9CleanupComplete), residualInventories: inventories, trackedPidResidual: inventories.some((entry) => entry.trackedPidPresent) };
  }

  result(jobId) {
    const snapshot = this.observe(jobId);
    if (!snapshot) throw new Error(`Unknown job: ${jobId}`);
    if (!TERMINAL.has(snapshot.status)) return { status: "RESULT_NOT_READY", jobId, snapshot };
    return { status: snapshot.status, jobId, result: snapshot.result, error: snapshot.error, snapshot };
  }

  async cancel(jobId, reason = "Cancelled by host") {
    const runtime = this.jobs.get(jobId);
    if (!runtime) return false;
    if (TERMINAL.has(runtime.state.status)) return false;
    runtime.pendingTerminalStatus = "CANCELLED";
    await this.#cleanup(runtime, "cancel");
    this.#finish(runtime, "CANCELLED", null, { code: "AGY_CANCELLED", message: reason });
    return true;
  }

  #persist(runtime) {
    writeJson(path.join(runtime.jobDir, "job.json"), runtime.state);
    writeJson(path.join(runtime.jobDir, "progress.json"), {
      jobId: runtime.state.jobId, status: runtime.state.status, observedAt: iso(), eventCount: runtime.state.eventCount,
      milestones: runtime.state.milestones, cleanup: runtime.state.cleanup, error: runtime.state.error,
    });
    writeJson(path.join(runtime.jobDir, "timings.json"), { jobId: runtime.state.jobId, timestamps: runtime.state.timestamps, breakdown: timingBreakdown(runtime.state.timestamps) });
  }

  #launch(runtime, prompt) {
    let resolved;
    try { resolved = this.resolveExecutable({ registryExecutable: this.registryExecutable, env: this.env }); }
    catch (error) { this.#finish(runtime, "FAILED", null, { code: error.code || "AGY_EXECUTABLE_NOT_FOUND", message: error.message }); return; }
    const logPath = path.join(runtime.jobDir, "cli.log");
    const args = [...runtime.invocationArgs, "--print", prompt, "--output-format", "stream-json", "--sandbox", "--print-timeout", `${Math.ceil(runtime.state.hardDeadlineMs / 1_000)}s`, "--log-file", logPath];
    runtime.state.authEnvironment = snapshotAuthEnvironment({
      env: this.env, cwd: runtime.state.cwd, executable: resolved.executable, argv: args,
      sandbox: { cliSandbox: true, filesystemIsolation: "NOT_OBSERVED" },
    });
    runtime.state.timestamps.t1SpawnRequested = iso();
    let child;
    try { child = this.spawn(resolved.executable, args, { cwd: runtime.state.cwd, env: this.env, shell: false, stdio: ["ignore", "pipe", "pipe"], windowsHide: true }); }
    catch (error) { this.#finish(runtime, "FAILED", null, { code: "AGY_SPAWN_ERROR", message: error.message }); return; }
    runtime.child = child;
    runtime.state.pid = child.pid || null;
    runtime.state.executable = resolved.executable;
    runtime.state.executableSource = resolved.source;
    runtime.state.argv = runtime.state.authEnvironment.argv;
    runtime.state.timestamps.t2ChildSpawned = iso();
    runtime.state.milestones.spawnedAt = iso();
    this.#persist(runtime);
    runtime.identityPromise = this.inspectProcess(child.pid).then((identity) => {
      runtime.processIdentity = identity; runtime.state.processIdentity = identity;
      writeJson(path.join(runtime.jobDir, "process-info.json"), { executable: resolved.executable, executableSource: resolved.source, argv: runtime.state.authEnvironment.argv, cwd: runtime.state.cwd, pid: child.pid || null, identity, environment: runtime.state.authEnvironment, observedAt: iso() });
      this.#persist(runtime);
    }).catch(() => null);
    runtime.hardTimer = setTimeout(async () => {
      if (TERMINAL.has(runtime.state.status)) return;
      runtime.pendingTerminalStatus = "HARD_TIMEOUT";
      await this.#cleanup(runtime, "hard_deadline");
      this.#finish(runtime, "HARD_TIMEOUT", null, { code: "AGY_HARD_TIMEOUT", message: `Hard deadline exceeded ${runtime.state.hardDeadlineMs}ms` });
    }, runtime.state.hardDeadlineMs);
    child.stdout?.setEncoding("utf8"); child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk) => {
      const value = String(chunk); const at = iso();
      if (!runtime.state.timestamps.t4FirstStdoutByte) runtime.state.timestamps.t4FirstStdoutByte = at;
      appendJsonl(path.join(runtime.jobDir, "stdout.timeline.jsonl"), { at, bytes: Buffer.byteLength(value) });
      this.#observeInteractiveEvidence(runtime, value, "stdout");
      this.#consumeStdout(runtime, value);
    });
    child.stderr?.on("data", (chunk) => {
      const value = String(chunk); const at = iso();
      if (!runtime.state.timestamps.t3FirstStderrByte) runtime.state.timestamps.t3FirstStderrByte = at;
      if (/auth|login|credential|session|token refresh|eligibility/i.test(value)) runtime.state.authObservation = "AUTH_ACTIVITY_OBSERVED";
      appendJsonl(path.join(runtime.jobDir, "stderr.timeline.jsonl"), { at, bytes: Buffer.byteLength(value), text: redactDiagnosticText(value) });
      fs.appendFileSync(path.join(runtime.jobDir, "stderr.log"), redactDiagnosticText(value)); runtime.state.stderrBytes += Buffer.byteLength(value); this.#persist(runtime);
      // Diagnostics can straddle pipe chunks; retain only a bounded in-memory tail.
      runtime.stderrDiagnosticTail = ((runtime.stderrDiagnosticTail || "") + value).slice(-65536);
      this.#observeInteractiveEvidence(runtime, runtime.stderrDiagnosticTail, "stderr");
    });
    child.once("error", (error) => { if (!TERMINAL.has(runtime.state.status)) this.#finish(runtime, "FAILED", null, { code: "AGY_PROCESS_ERROR", message: error.message }); });
    child.once("close", (exitCode, signal) => this.#onClose(runtime, exitCode, signal));
  }

  #consumeStdout(runtime, chunk) {
    runtime.stdoutRemainder += chunk;
    const lines = runtime.stdoutRemainder.split(/\r?\n/);
    runtime.stdoutRemainder = lines.pop();
    for (const line of lines) this.#consumeEvent(runtime, line);
  }

  #consumeEvent(runtime, line) {
    if (!line.trim()) return;
    const at = iso();
    let event;
    try { event = JSON.parse(line); }
    catch { appendJsonl(path.join(runtime.jobDir, "events.jsonl"), { at, raw: redactDiagnosticText(line), parseError: "INVALID_STREAM_JSON" }); runtime.state.eventCount += 1; this.#persist(runtime); return; }
    appendJsonl(path.join(runtime.jobDir, "events.jsonl"), redactDiagnosticValue({ at, event }));
    runtime.state.eventCount += 1;
    this.#observeInteractiveEvidence(runtime, JSON.stringify(event), "stream-json");
    if (runtime.pendingTerminalStatus) { this.#persist(runtime); return; }
    if (!runtime.state.timestamps.t5FirstParseableStreamEvent) runtime.state.timestamps.t5FirstParseableStreamEvent = at;
    if (!runtime.state.milestones.firstEventAt) runtime.state.milestones.firstEventAt = at;
    if (!runtime.state.milestones.firstModelEventAt && (event.event === "step_update" || event.event === "text_delta" || event.event === "message")) {
      runtime.state.milestones.firstModelEventAt = at; runtime.state.timestamps.t6FirstModelContentEvent = at;
    }
    if (isTerminalOutputEvent(event)) {
      runtime.state.terminalChannelEvents.push(redactDiagnosticValue({ at, event }));
      this.#persist(runtime);
      return;
    }
    if (isToolInvocation(event)) {
      runtime.state.toolInvocationEvents.push(redactDiagnosticValue({ at, event }));
      this.#persist(runtime);
      runtime.pendingTerminalStatus = "FAILED";
      void this.#cleanup(runtime, "tool_free_policy_violation").then(() => this.#finish(runtime, "FAILED", null, { code: "TOOL_FREE_POLICY_VIOLATION", message: "Observed a tool invocation in tool-free review stream" }));
      return;
    }
    if (event.event === "result") this.#onResultEvent(runtime, event.result, at);
    this.#persist(runtime);
  }

  #onResultEvent(runtime, result, at) {
    if (TERMINAL.has(runtime.state.status)) return;
    runtime.state.milestones.terminalResultAt = at;
    runtime.state.timestamps.t7TerminalResultEvent = at;
    writeJson(path.join(runtime.jobDir, "result.json"), redactDiagnosticValue(result || null));
    const structuredOutput = result?.structured_output && typeof result.structured_output === "object" && !Array.isArray(result.structured_output) ? result.structured_output : null;
    const response = structuredOutput ? JSON.stringify(structuredOutput) : (typeof result?.response === "string" ? result.response : "");
    const parsed = runtime.isReview ? parseReviewResponse(response) : null;
    const valid = result?.status === "SUCCESS" && (runtime.isReview ? parsed.valid : response.trim().length > 0);
    if (!valid) {
      let code = result?.status !== "SUCCESS" ? "AGY_TERMINAL_ERROR" : (runtime.isReview ? "REVIEW_RESPONSE_INVALID" : "DIAGNOSTIC_RESPONSE_EMPTY");
      if (result?.status !== "SUCCESS" && result?.error) {
        const classified = classifyAntigravityError(result.error, result.status);
        if (classified && classified !== "UNKNOWN_AGY_ERROR") code = classified;
      }
      this.#finish(runtime, "FAILED", { response, parsed, raw: result || null }, { code, message: result?.error || parsed?.errors?.join(",") || "Invalid terminal result" });
      // Terminal failure clears the execution watchdog too. Reap a child that
      // stays alive after an error/invalid response without treating it as success.
      runtime.resultTimer = setTimeout(() => { if (!runtime.childClosed) void this.#cleanup(runtime, "terminal_result_rejected"); }, this.resultCleanupGraceMs);
      return;
    }
    this.#finish(runtime, "COMPLETED", { response, parsed, raw: result, observability: { mode: "stream-json", eventCount: runtime.state.eventCount, toolInvocationEvents: runtime.state.toolInvocationEvents } }, null);
    runtime.resultTimer = setTimeout(() => { if (!runtime.childClosed) void this.#cleanup(runtime, "terminal_result_grace"); }, this.resultCleanupGraceMs);
  }

  #observeInteractiveEvidence(runtime, value, source) {
    if ((TERMINAL.has(runtime.state.status) && runtime.state.status !== "COMPLETED") || runtime.pendingTerminalStatus) return;
    const detected = detectInteractiveState(value);
    if (!detected) return;
    const at = iso();
    runtime.state.authObservation = detected.status;
    runtime.state.substate = detected.status;
    runtime.state.authEvidence.push({ at, source, status: detected.status, evidence: detected.evidence });
    this.#persist(runtime);
    runtime.pendingTerminalStatus = detected.status;
    if (runtime.state.status === "COMPLETED") {
      // A post-result auth prompt invalidates the result even though the result
      // event already terminalized the stream. The adapter checks authEvidence.
      void this.#cleanup(runtime, `interactive_${detected.status.toLowerCase()}`);
      return;
    }
    void this.#cleanup(runtime, `interactive_${detected.status.toLowerCase()}`).then(() => {
      this.#finish(runtime, detected.status, null, {
        code: `AGY_${detected.status}`,
        message: `Explicit ${detected.status} evidence observed from ${source}`,
        classification: "RUNTIME_ENVIRONMENT_FAILURE",
        qualificationDisposition: "ENVIRONMENT_NOT_READY",
      });
    });
  }

  #onClose(runtime, exitCode, signal) {
    runtime.childClosed = true;
    clearTimeout(runtime.resultTimer);
    runtime.state.milestones.processExitedAt = iso();
    runtime.state.timestamps.t8ProcessExit = runtime.state.milestones.processExitedAt;
    runtime.state.exit = { exitCode: Number.isInteger(exitCode) ? exitCode : null, signal: signal || null };
    const trustedTerminalResult = runtime.state.status === "COMPLETED" && Boolean(runtime.state.timestamps.t7TerminalResultEvent)
      && runtime.state.result?.raw?.status === "SUCCESS"
      && (runtime.isReview ? runtime.state.result?.parsed?.valid === true : Boolean(runtime.state.result?.response?.trim()))
      && runtime.state.toolInvocationEvents.length === 0 && runtime.state.authEvidence.length === 0
      && !runtime.pendingTerminalStatus;
    runtime.state.lifecycle.trustedTerminalResult = trustedTerminalResult;
    // The process can naturally exit between the grace timer and SIGTERM delivery.
    // Preserve a clean exit in that race, but never accept cancel/timeout/force cleanup.
    const naturalGraceRace = trustedTerminalResult && exitCode === 0 && !signal
      && runtime.state.cleanup.reason === "terminal_result_grace" && !runtime.state.cleanup.forced
      && runtime.state.cleanup.warnings.length === 0;
    runtime.state.lifecycle.outcome = !runtime.state.cleanup.requested || naturalGraceRace ? "NATURAL_EXIT"
      : runtime.state.cleanup.reason === "terminal_result_grace" && trustedTerminalResult && exitCode === null && signal === "SIGTERM"
        ? "HOST_TERMINATED_AFTER_VALID_RESULT" : "FORCED_CLEANUP_WITHOUT_RESULT";
    if (!runtime.state.cleanup.requested) {
      runtime.state.cleanup.outcome = "NATURAL_EXIT"; runtime.state.cleanup.completedAt = runtime.state.timestamps.t8ProcessExit;
      runtime.state.timestamps.t9CleanupComplete = runtime.state.timestamps.t8ProcessExit;
    }
    if (!TERMINAL.has(runtime.state.status) && runtime.pendingTerminalStatus) this.#persist(runtime);
    else if (!TERMINAL.has(runtime.state.status)) {
      const diagnostic = parseAgyError(runtime.stderrDiagnosticTail);
      this.#finish(runtime, "FAILED", null, diagnostic
        ? { code: classifyAntigravityError(runtime.stderrDiagnosticTail), message: `AGY_ERROR canonical status ${diagnostic.status}; no terminal result` }
        : { code: "AGY_NO_TERMINAL_RESULT", message: `AGY exited before a valid result (code=${exitCode}, signal=${signal || "none"})` });
    }
    else this.#persist(runtime);
  }

  async #cleanup(runtime, reason) {
    if (runtime.state.cleanup.requested) return;
    runtime.state.cleanup.requested = true; runtime.state.cleanup.reason = reason;
    runtime.state.cleanup.gracefulAttempted = true;
    try { runtime.child?.kill?.("SIGTERM"); } catch { runtime.state.cleanup.warnings.push("GRACEFUL_KILL_FAILED"); }
    if (this.cleanupGraceMs) await new Promise((resolve) => setTimeout(resolve, this.cleanupGraceMs));
    if (runtime.childClosed) { runtime.state.cleanup.completedAt = iso(); runtime.state.timestamps.t9CleanupComplete = runtime.state.cleanup.completedAt; this.#persist(runtime); return; }
    if (!runtime.processIdentity && runtime.identityPromise) await Promise.race([runtime.identityPromise, new Promise((resolve) => setTimeout(resolve, 750))]);
    const current = await this.inspectProcess(runtime.state.pid);
    const expected = runtime.processIdentity;
    const same = Boolean(expected && current && expected.pid === current.pid && expected.creationDate === current.creationDate);
    runtime.state.cleanup.pidIdentityVerified = same;
    if (same) { await this.forceKillTree(runtime.state.pid); runtime.state.cleanup.forced = true; }
    else runtime.state.cleanup.warnings.push(expected ? "PID_IDENTITY_MISMATCH_NO_FORCE_KILL" : "PID_IDENTITY_UNAVAILABLE_NO_FORCE_KILL");
    runtime.state.cleanup.completedAt = iso(); runtime.state.timestamps.t9CleanupComplete = runtime.state.cleanup.completedAt; this.#persist(runtime);
  }

  #finish(runtime, status, result, error) {
    if (TERMINAL.has(runtime.state.status)) return;
    clearTimeout(runtime.hardTimer); clearTimeout(runtime.resultTimer);
    runtime.state.status = status; runtime.state.finishedAt = iso(); runtime.state.durationMs = Date.parse(runtime.state.finishedAt) - Date.parse(runtime.state.startedAt);
    runtime.state.result = redactDiagnosticValue(result); runtime.state.error = redactDiagnosticValue(error);
    writeJson(path.join(runtime.jobDir, "final-status.json"), { jobId: runtime.state.jobId, status, finishedAt: runtime.state.finishedAt, error: redactDiagnosticValue(error) });
    this.#persist(runtime);
  }
}

module.exports = { AgyRuntimeJobManager, TERMINAL, defaultForceKillTree, defaultInspectProcess, detectInteractiveState, isTerminalOutputEvent, isToolInvocation, redactDiagnosticText, timingBreakdown };
