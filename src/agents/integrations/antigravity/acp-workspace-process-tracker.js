"use strict";

const { spawn } = require("node:child_process");
const { StringDecoder } = require("node:string_decoder");
const { census, ScopedProcessTracker } = require("./scoped-process-tracker.js");

const REQUEST_LIMIT_MS = 5000;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const observerScript = [
  "$ErrorActionPreference = 'Stop'",
  "[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)",
  "$needle = $env:OMA_PROCESS_SCOPE.Replace([char]92,[char]47).TrimEnd('/') + '/'",
  "while ($null -ne ($seq = [Console]::ReadLine())) {",
  "  try {",
  "    $rows = @(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,CreationDate,CommandLine -ErrorAction Stop | ForEach-Object {",
  "      [pscustomobject]@{ pid = $_.ProcessId; parentPid = $_.ParentProcessId; name = $_.Name; creationDate = $_.CreationDate.ToUniversalTime().ToString('o'); scoped = [bool]($_.CommandLine -and $_.CommandLine.Replace([char]92,[char]47).IndexOf($needle, [StringComparison]::OrdinalIgnoreCase) -ge 0) }",
  "    })",
  "    $message = @{seq = [int]$seq; ok = $true; rows = $rows}",
  "  } catch { $message = @{seq = [int]$seq; ok = $false} }",
  "  [Console]::WriteLine((ConvertTo-Json -InputObject $message -Depth 4 -Compress))",
  "  [Console]::Out.Flush()",
  "}"
].join("\n");

const observerError = code => Object.assign(new Error(code), { code });

function codeOf(error) {
  if (error?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return "PROCESS_CENSUS_OUTPUT_LIMIT";
  if (error?.killed || error?.code === "ETIMEDOUT") return "PROCESS_CENSUS_TIMEOUT";
  if (error instanceof SyntaxError) return "PROCESS_CENSUS_INVALID_JSON";
  if (typeof error?.code === "string" && /^PROCESS_CENSUS_[A-Z_]+$/.test(error.code)) return error.code;
  return "PROCESS_CENSUS_FAILED";
}

function requireRows(rows) {
  if (!Array.isArray(rows) || !rows.length || rows.some(row =>
    !row || !Number.isInteger(row.pid) || !Number.isInteger(row.parentPid) ||
    !Number.isFinite(Date.parse(row.creationDate)) || typeof row.name !== "string" ||
    typeof row.scoped !== "boolean" || Object.keys(row).length !== 5)) {
    throw observerError("PROCESS_CENSUS_INVALID_ROWS");
  }
  return rows;
}

// The observer receives sequence numbers only. Raw command lines stay inside the
// CIM query and are never sent to Node, included in snapshots, or persisted.
class WindowsCensusObserver {
  constructor(scope, launch = spawn) {
    this.child = launch("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", observerScript],
      { env: { ...process.env, OMA_PROCESS_SCOPE: scope }, windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
    this.seq = 0;
    this.failure = null;
    this.pending = null;
    this.closing = false;
    this.exited = false;
    this.exit = null;
    this.closed = new Promise(resolve => this.child.once("close", (code, signal) => {
      this.exited = true;
      this.exit = { code, signal };
      if (!this.closing || this.pending || code !== 0 || signal) this.fail("PROCESS_CENSUS_OBSERVER_EXIT");
      resolve();
    }));
    this.child.once("error", () => this.fail("PROCESS_CENSUS_OBSERVER_START"));
    this.child.stdin.on("error", () => this.fail("PROCESS_CENSUS_OBSERVER_PIPE"));
    this.child.stdout.on("error", () => this.fail("PROCESS_CENSUS_OBSERVER_PIPE"));
    this.child.stdout.on("data", chunk => this.accept(chunk));
  }

  fail(code) {
    if (this.failure) return;
    this.failure = code;
    if (this.pending) {
      clearTimeout(this.pending.timer);
      this.pending.reject(observerError(code));
      this.pending = null;
    }
    if (!this.exited && this.child.pid) this.child.kill();
  }

  accept(chunk) {
    if (this.failure) return;
    const pending = this.pending;
    if (!pending) return this.fail("PROCESS_CENSUS_PROTOCOL");
    pending.bytes += chunk.length;
    if (pending.bytes > MAX_RESPONSE_BYTES) return this.fail("PROCESS_CENSUS_OUTPUT_LIMIT");
    pending.buffer += pending.decoder.write(chunk);
    const end = pending.buffer.indexOf("\n");
    if (end < 0) return;
    if (end !== pending.buffer.length - 1) return this.fail("PROCESS_CENSUS_PROTOCOL");
    try {
      const response = JSON.parse(pending.buffer.slice(0, end));
      if (!response || response.seq !== this.seq) throw observerError("PROCESS_CENSUS_PROTOCOL");
      if (response.ok !== true) throw observerError("PROCESS_CENSUS_CIM_ERROR");
      const rows = requireRows(response.rows);
      clearTimeout(pending.timer);
      this.pending = null;
      pending.resolve(rows);
    } catch (error) { this.fail(codeOf(error)); }
  }

  sample() {
    if (this.failure || this.pending || this.closing) {
      return Promise.reject(observerError(this.failure || "PROCESS_CENSUS_OBSERVER_UNAVAILABLE"));
    }
    return new Promise((resolve, reject) => {
      this.pending = {
        resolve, reject, buffer: "", bytes: 0, decoder: new StringDecoder("utf8"),
        timer: setTimeout(() => this.fail("PROCESS_CENSUS_TIMEOUT"), REQUEST_LIMIT_MS)
      };
      try { this.child.stdin.write(String(++this.seq) + "\n"); }
      catch { this.fail("PROCESS_CENSUS_OBSERVER_PIPE"); }
    });
  }

  async close() {
    this.closing = true;
    if (!this.failure && !this.exited) this.child.stdin.end();
    const kill = setTimeout(() => this.fail("PROCESS_CENSUS_OBSERVER_STOP_TIMEOUT"), 1000);
    let deadline;
    try {
      await Promise.race([this.closed, new Promise((_, reject) => {
        deadline = setTimeout(() => reject(observerError("PROCESS_CENSUS_OBSERVER_CLEANUP_UNVERIFIED")), 2500);
      })]);
    } finally { clearTimeout(kill); clearTimeout(deadline); }
  }
}

class AcpWorkspaceProcessTracker extends ScopedProcessTracker {
  constructor(scope, { createObserver = path => new WindowsCensusObserver(path), fallback = census, ...options } = {}) {
    super(scope, options);
    this.failures = [];
    this.observer = null;
    this.reportedObserverFailure = false;
    this.finalSamples = 0;
    this.inventory = async () => {
      const stage = this.stopped ? (++this.finalSamples === 1 ? "survivors" : "residuals") : "active";
      const at = new Date().toISOString();
      const start = performance.now();
      let usedFallback = false;
      try {
        this.observer ||= createObserver(scope);
        if (!this.observer.failure) return await this.observer.sample();
        // A helper can exit between samples. Preserve the gap, even when a
        // subsequent independent census supplies usable cleanup evidence.
        this.recordObserverFailure(stage);
        usedFallback = true;
        return requireRows(await fallback(scope));
      } catch (error) {
        const code = codeOf(error);
        if (this.observer?.failure === code) this.reportedObserverFailure = true;
        this.failures.push({ stage, at, durationMs: Math.round(performance.now() - start), code });
        if (this.stopped && !usedFallback) {
          this.errors.push(code);
          return requireRows(await fallback(scope));
        }
        throw observerError(code);
      }
    };
  }

  recordObserverFailure(stage) {
    if (!this.observer?.failure || this.reportedObserverFailure) return;
    this.reportedObserverFailure = true;
    this.failures.push({ stage, at: new Date().toISOString(), durationMs: null, code: this.observer.failure });
    this.errors.push(this.observer.failure);
  }

  async finish() {
    let tree;
    try { tree = await super.finish(); }
    catch (error) {
      const code = codeOf(error);
      this.errors.push(code);
      // No authoritative final inventory. Keep every observed member as a
      // possible survivor and distinguish this explicitly from verified rows.
      tree = { complete: false, residualsVerified: false, snapshots: this.snapshots, inspectedRoot: this.inspectedRoot,
        observed: [...this.known.values()], residuals: [...this.known.values()], unownedScoped: this.unownedScoped,
        errors: this.errors };
    }
    finally {
      if (this.observer) {
        try { await this.observer.close(); } catch (error) { this.errors.push(codeOf(error)); }
        this.recordObserverFailure("observer_cleanup");
      }
    }
    return { residualsVerified: true, ...tree, complete: tree.complete && this.errors.length === 0,
      failures: this.failures, observer: this.observer && { pid: this.observer.child.pid, exit: this.observer.exit } };
  }
}

module.exports = { AcpWorkspaceProcessTracker, WindowsCensusObserver };
