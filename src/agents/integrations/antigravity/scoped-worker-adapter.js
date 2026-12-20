"use strict";
const fs = require("node:fs"), path = require("node:path"), crypto = require("node:crypto");
const { spawn, execFileSync } = require("node:child_process");
const { AntigravityProcessAdapter, getAntigravityRuntimeIdentity } = require("../../../antigravity-process-adapter.js");
const { isToolInvocation, defaultInspectProcess, defaultForceKillTree } = require("./runtime-job-manager.js");
const { listAgyProcesses } = require("./state-metadata.js");
const { resolveAgyEnvironment, detectInteractiveState, redactDiagnosticValue, classifyAntigravityError } = require("./runtime-signals.js");
const { allowedCall, verifyScopedLaunch, diagnosticMatches, diagnosticStreamMatches } = require("./scoped-read-policy.js");
const { ScopedProcessTracker } = require("./scoped-process-tracker.js");
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
function permittedEvent(event) {
  const step = event?.step_update, params = step?.tool_info?.parameters;
  return step?.tool_name === "call_mcp_tool" && step.tool_info?.name === "call_mcp_tool"
    && allowedCall(step.tool_name, params);
}
function scopedInteractiveEvent(event) {
  // Tool results and model prose are untrusted task data, not CLI auth evidence.
  const error = event?.event === "error" ? event.error
    : event?.event === "result" && event.result?.status === "ERROR" ? event.result.error : null;
  if (!error) return null;
  const canonical = typeof error === "object" ? error.canonicalStatus ?? error.code : null;
  if (canonical === "UNAUTHENTICATED") return { status: "AUTH_REQUIRED", evidence: "CLI error canonical status UNAUTHENTICATED" };
  if (canonical === "PERMISSION_DENIED") return { status: "PERMISSION_REQUIRED", evidence: "CLI error canonical status PERMISSION_DENIED" };
  return detectInteractiveState(typeof error === "string" ? error : JSON.stringify(error));
}
function scopedProcessInventory() {
  const ps = "$p = @(Get-CimInstance Win32_Process -ErrorAction Stop | Where-Object { $_.Name -eq 'oma-file-guard.exe' -or ($_.Name -eq 'node.exe' -and $_.CommandLine -like '*oma-scoped-file-mcp.js*') } | ForEach-Object { [pscustomobject]@{ pid=$_.ProcessId; parentPid=$_.ParentProcessId; creationDate=$_.CreationDate.ToUniversalTime().ToString('o') } }); ConvertTo-Json -InputObject $p -Compress";
  const result = JSON.parse(execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], { encoding: "utf8", windowsHide: true, timeout: 5000 }));
  if (!Array.isArray(result)) throw new Error("SCOPED_INVENTORY_INVALID");
  return result;
}

// Opt-in integration adapter. No change to the certified reviewer implementation.
class ScopedWorkerAdapter {
  constructor({ root = process.cwd(), baseAdapter, authorizeTask } = {}) {
    this.root = root;
    this.base = baseAdapter || new AntigravityProcessAdapter({ root });
    this.authorizeTask = authorizeTask;
    this.active = new Map();
    this.reserved = false;
  }
  healthCheck() { return this.base.healthCheck(); }
  getRuntimeHealth() { return this.base.getRuntimeHealth(); }
  async cancel(id) { const entry = this.active.get(id); return entry ? entry.stop("CANCELLED") : this.base.cancel(id); }
  async runTask(task, context = {}) {
    if (task.executionProfile !== "scoped_workspace_read") return this.base.runTask(task, context);
    const authorized = await this.authorizeTask?.(task, context);
    if (!authorized) return { status: "ERROR", error: { code: "HOST_CONTRACT_REQUIRED", message: "Host-side authorization required" } };
    return this.runScoped(task, authorized, context.abortSignal);
  }
  async runScoped(task, spec, signal) {
    if (this.reserved) throw new Error("SCOPED_SERIAL_ONLY");
    this.reserved = true;
    try { return await this.#executeScoped(task, spec, signal); }
    finally { this.reserved = false; }
  }
  async #executeScoped(task, spec, signal) {
    if (this.active.size) throw new Error("SCOPED_SERIAL_ONLY");
    verifyScopedLaunch(spec);
    if ((await listAgyProcesses()).length || scopedProcessInventory().length) throw new Error("AGY_PROCESS_BUSY");
    if (!spec.userApproval || !spec.agentDirectory || !spec.evidenceRoot || !spec.auditPath || !spec.contractPath) throw new Error("INVALID_HOST_AUTHORIZATION");
    const timeoutMs = task.timeoutMs ?? 90000;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 90000) throw new Error("INVALID_DEADLINE");
    const identity = getAntigravityRuntimeIdentity();
    const output = path.join(spec.evidenceRoot, "job-" + crypto.randomUUID()); fs.mkdirSync(output);
    const args = ["--print", task.prompt, "--output-format", "stream-json", "--sandbox", "--disable-slash-commands", "--agent", "oma-scoped-read", "--add-dir", spec.agentDirectory, "--print-timeout", `${Math.ceil(timeoutMs / 1000)}s`, "--log-file", path.join(output, "cli.log")];
    const startedAt = Date.now(), events = [], toolEvents = [], warnings = [];
    const tracker = new ScopedProcessTracker(spec.evidenceRoot);
    let closed = false, stopReason = null, forced = false, result = null, tail = "", stderr = "", totalBytes = 0, postResultTimer, firstEventMs = null, terminalMs = null;
    verifyScopedLaunch(spec); // Recheck immediately before spawn, not only at authorization time.
    const child = spawn(identity.executable, args, { cwd: spec.agentDirectory, env: resolveAgyEnvironment(), windowsHide: true, shell: false, stdio: ["ignore", "pipe", "pipe"] });
    tracker.start(child.pid, () => !closed && child.exitCode === null && child.signalCode === null);
    const processIdentity = defaultInspectProcess(child.pid);
    let stopping;
    const stop = reason => {
      if (stopReason === "TERMINAL_RESULT_GRACE" && reason !== "TERMINAL_RESULT_GRACE") stopReason = reason;
      if (stopping) return stopping;
      stopReason = reason;
      stopping = (async () => {
        if (!closed) child.kill("SIGTERM");
        await sleep(1000);
        if (!closed) {
          const expected = await processIdentity, actual = await defaultInspectProcess(child.pid);
          if (expected && actual && expected.pid === actual.pid && expected.creationDate === actual.creationDate) { forced = true; await defaultForceKillTree(child.pid); }
          else warnings.push("PID_IDENTITY_UNAVAILABLE");
        }
      })();
      return stopping;
    };
    this.active.set(task.taskId, { stop });
    const onAbort = () => void stop("CANCELLED"); signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
    const deadline = setTimeout(() => void stop("HARD_TIMEOUT"), timeoutMs);
    const exitPromise = new Promise(resolve => {
      child.once("error", e => warnings.push(e.code || "SPAWN_ERROR"));
      child.once("close", (exitCode, processSignal) => { closed = true; clearTimeout(deadline); clearTimeout(postResultTimer); resolve({ exitCode, signal: processSignal }); });
    });
    const accept = line => {
      if (!line.trim()) return;
      let event; try { event = JSON.parse(line); } catch { warnings.push("INVALID_STREAM_JSON"); void stop("INVALID_STREAM_JSON"); return; }
      firstEventMs ??= Date.now() - startedAt;
      events.push(redactDiagnosticValue(event));
      if (event.event === "init" && event.init?.agent !== "oma-scoped-read") { void stop("SCOPED_AGENT_NOT_LOADED"); return; }
      const interactive = scopedInteractiveEvent(event);
      if (interactive) { void stop(interactive.status); return; }
      if (isToolInvocation(event)) {
        toolEvents.push(event);
        const fixedCallProbe = diagnosticStreamMatches(spec.diagnosticCall, event.step_update, toolEvents.map(e => e.step_update));
        const probe = fixedCallProbe || spec.diagnosticProbePath && event.step_update?.tool_name === "view_file"
          && event.step_update?.tool_info?.name === "view_file"
          && event.step_update?.tool_info?.parameters?.AbsolutePath === spec.diagnosticProbePath;
        if (!permittedEvent(event) && !probe) { void stop("TOOL_POLICY_VIOLATION"); return; }
        // The negative diagnostic needs the actual CLI denial event, not an ACTIVE-only stop.
        // This observation exception never changes the pre-execution Hook (which still denies).
        if (probe && !permittedEvent(event) && event.step_update.state === "DONE") { void stop("DIAGNOSTIC_NATIVE_TOOL_EXECUTED"); return; }
      }
      if (event.event === "result") {
        if (result) { warnings.push("DUPLICATE_TERMINAL"); void stop("DUPLICATE_TERMINAL"); return; }
        result = event.result; terminalMs = Date.now() - startedAt;
        postResultTimer = setTimeout(() => { if (!closed) void stop("TERMINAL_RESULT_GRACE"); }, 2000);
      }
    };
    child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");
    child.stdout.on("data", chunk => {
      totalBytes += Buffer.byteLength(chunk);
      if (totalBytes > 4 * 1048576) { void stop("STREAM_LIMIT"); return; }
      tail += chunk;
      if (Buffer.byteLength(tail) > 1048576) { void stop("LINE_LIMIT"); tail = ""; return; }
      const lines = tail.split(/\r?\n/); tail = lines.pop(); for (const line of lines) accept(line);
    });
    child.stderr.on("data", chunk => { stderr = (stderr + chunk).slice(-65536); const detected = detectInteractiveState(stderr); if (detected) void stop(detected.status); });
    let observer, processTree;
    try {
      const exit = await Promise.race([exitPromise, new Promise(resolve => { observer = setTimeout(() => {
        warnings.push("CLEANUP_OBSERVER_EXPIRED"); child.stdout.destroy(); child.stderr.destroy(); child.unref(); resolve({ exitCode: null, signal: null });
      }, timeoutMs + 15000); })]);
      if (tail.trim()) accept(tail);
      if (stopping) await stopping;
      processTree = await tracker.finish();
      try { verifyScopedLaunch(spec, { checkExpiry: false }); } catch { warnings.push("SCOPED_BINDING_CHANGED_DURING_RUN"); }
      const hookAudit = fs.existsSync(spec.hookAuditPath) ? fs.readFileSync(spec.hookAuditPath, "utf8").split(/\r?\n/).filter(Boolean).map(JSON.parse) : [];
      const executedSteps = [...new Set(toolEvents.filter(e => permittedEvent(e)).map(e => e.step_update.step_index))];
      const hookCorroborated = executedSteps.every(index => Number.isInteger(index) && hookAudit.some(a => a.event === "decision" && a.stepIdx === index && a.decision === "allow" && a.tool === "call_mcp_tool"));
      if (!hookCorroborated) warnings.push("SCOPED_HOOK_CORROBORATION_MISSING");
      if (result?.status === "SUCCESS" && !events.some(e => e.event === "init" && e.init?.agent === "oma-scoped-read")) warnings.push("SCOPED_AGENT_NOT_LOADED");
      if (toolEvents.some(e => e.step_update?.state === "ERROR")) warnings.push("SCOPED_TOOL_EXECUTION_ERROR");
      const after = await listAgyProcesses();
      let children = scopedProcessInventory();
      // Broker sees pipe EOF after CLI termination; wait for the bounded native read to settle.
      for (let i = 0; children.length && i < 6; i++) { await sleep(1000); children = scopedProcessInventory(); }
      const clean = processTree.complete && after.length === 0 && children.length === 0 && closed;
      const validExit = exit.exitCode === 0 && !exit.signal || (exit.exitCode === null && exit.signal === "SIGTERM" && stopReason === "TERMINAL_RESULT_GRACE");
      const success = clean && !forced && warnings.length === 0 && validExit && (!stopReason || stopReason === "TERMINAL_RESULT_GRACE") && result?.status === "SUCCESS" && typeof result.response === "string" && result.response.trim();
      const status = stopReason === "CANCELLED" ? "CANCELLED" : stopReason === "HARD_TIMEOUT" ? "TIMEOUT" : success ? "SUCCESS" : "ERROR";
      const executionError = result?.status === "ERROR" && result.error ? classifyAntigravityError(typeof result.error === "string" ? result.error : JSON.stringify(result.error)) : null;
      const record = { status, response: result?.response || "", error: success ? null : { code: stopReason || executionError || "SCOPED_EXECUTION_FAILED" }, durationMs: Date.now() - startedAt,
        metadata: { identity, output, exit, stopReason, forced, warnings, firstEventMs, terminalMs, toolEvents: redactDiagnosticValue(toolEvents), cleanupComplete: clean,
          processTree, policyHash: spec.policyHash, hookCorroborated, hookAudit, terminalResultStatus: result?.status || null,
          residuals: { agy: after, broker: children }, lifecycle: success ? exit.exitCode === 0 ? "NATURAL_EXIT" : "HOST_TERMINATED_AFTER_VALID_RESULT" : "FORCED_CLEANUP_WITHOUT_RESULT", qualification: "NOT_PERFORMED" } };
      fs.writeFileSync(path.join(output, "events.json"), JSON.stringify(events, null, 2));
      fs.writeFileSync(path.join(output, "stderr.txt"), redactDiagnosticValue(stderr));
      fs.writeFileSync(path.join(output, "result.json"), JSON.stringify(record, null, 2));
      return record;
    } catch (error) {
      // An observer/inventory failure must not abandon a live child.
      if (!closed) await stop("HOST_OBSERVER_FAILURE");
      throw error;
    } finally {
      if (!processTree) { try { processTree = await tracker.finish(); fs.writeFileSync(path.join(output, "process-cleanup.json"), JSON.stringify(processTree, null, 2)); } catch { warnings.push("PROCESS_CLEANUP_UNVERIFIED"); } }
      clearTimeout(observer); clearTimeout(deadline); clearTimeout(postResultTimer); signal?.removeEventListener("abort", onAbort); this.active.delete(task.taskId);
    }
  }
}
module.exports = { ScopedWorkerAdapter, permittedEvent, scopedProcessInventory, scopedInteractiveEvent, diagnosticMatches };
