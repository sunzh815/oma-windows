"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");
const { spawn } = require("node:child_process");
const { createInterface } = require("node:readline");
const { eventKind } = require("../../../../scripts/lib/codex-restricted-launch");
const { CodexProcessAdapter, runtimeIdentity } = require("./adapter");
const { sessionArgs } = require("./session-argv");
const { HOST_BRIDGE_DISPATCH } = require("../../capability/bridge-dispatch");
const { scope } = require("../../../execution/session-contract");

const uuid = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
const fail = code => { throw Object.assign(new Error(code), { code }); };
function within(parent, child) {
  const relative = path.relative(parent, child);
  return relative === "" || (relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative));
}
function save(file, value) {
  const temp = file + "." + randomUUID() + ".tmp";
  fs.writeFileSync(temp, JSON.stringify(value, null, 2), { flag: "wx" });
  try { fs.renameSync(temp, file); }
  finally { fs.rmSync(temp, { force: true }); }
}

function watchJsonLines(stream, observation) {
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  lines.on("line", line => {
    if (!line.trim()) return;
    try {
      const value = JSON.parse(line);
      if (!value || typeof value.type !== "string") throw Error("EVENT_TYPE_REQUIRED");
      observation.events++;
      if (eventKind(value) === "unexpected") observation.unexpected++;
    } catch { observation.malformed++; }
  });
  lines.on("close", () => { observation.closed = true; });
}

function makeSessionAdapter(sessionId, executable) {
  const stream = { events:0, malformed:0, unexpected:0, closed:false };
  const adapter = new CodexProcessAdapter({ executable, spawn(bin,args,options) {
    const child = spawn(bin,sessionArgs(args,sessionId),options);
    watchJsonLines(child.stdout,stream);
    return child;
  } });
  return { cancel: id => adapter.cancel(id), async runTask(task, context) {
    const result = await adapter.runTask(task,context);
    result.metadata = {...result.metadata,sessionStream:{...stream}};
    return result;
  } };
}

// Created by the Host for an admitted, text-only task. No provider session ID
// or launch flags are accepted in the Worker request.
class CodexTaskSession {
  constructor({ stateRoot, executable, identify = runtimeIdentity, makeAdapter } = {}) {
    if (!path.isAbsolute(stateRoot || "")) fail("SESSION_STATE_ROOT_REQUIRED");
    fs.mkdirSync(stateRoot, { recursive: true });
    this.stateRoot = fs.realpathSync(stateRoot);
    this.executable = executable;
    this.identify = identify;
    this.makeAdapter = makeAdapter || makeSessionAdapter;
  }

  async turn(spec, prompt, { signal } = {}) {
    if (!spec || !["start", "resume", "recover"].includes(spec.action)
        || typeof spec.runId !== "string" || !spec.runId.trim()
        || typeof spec.taskId !== "string" || !spec.taskId.trim()
        || spec.owner !== "codex" || !path.isAbsolute(spec.workspace || "")
        || !Number.isSafeInteger(spec.timeoutMs) || spec.timeoutMs < 1 || spec.timeoutMs > 90000
        || Object.keys(spec).some(k => !["action", "runId", "taskId", "owner", "workspace", "timeoutMs"].includes(k)))
      fail("SESSION_HOST_SCOPE_INVALID");
    if (typeof prompt !== "string" || !prompt.trim() || Buffer.byteLength(prompt) > 32768) fail("SESSION_PROMPT_INVALID");
    const workspace = fs.realpathSync(spec.workspace);
    if (!fs.statSync(workspace).isDirectory() || within(workspace, this.stateRoot) || within(this.stateRoot, workspace))
      fail("SESSION_STATE_REQUIRES_SEPARATE_DIRECTORY");
    if (signal?.aborted) return { status: "CANCELLED", error: { code: "SESSION_CANCELLED_BEFORE_START" } };
    const identity = this.identify({ executable: this.executable });
    if (!identity.version || !identity.runtimeFingerprint || !path.isAbsolute(identity.executable || "")) fail("SESSION_RUNTIME_IDENTITY_REQUIRED");
    const binding = { runId: spec.runId, taskId: spec.taskId, owner: spec.owner, workspace,
      executable: identity.executable, version: identity.version, fingerprint: identity.runtimeFingerprint };
    const key = createHash("sha256").update(JSON.stringify([spec.runId, spec.taskId])).digest("hex");
    const file = path.join(this.stateRoot, key + ".json");
    const lock = path.join(this.stateRoot, "active.lock");
    let fd;
    try { fd = fs.openSync(lock, "wx"); }
    catch (e) { if (e.code === "EEXIST") fail("SESSION_LEASE_HELD"); throw e; }
    try {
      let record;
      if (spec.action === "start") {
        if (fs.existsSync(file)) fail("SESSION_ALREADY_EXISTS");
        record = { binding, sessionId: null, completedTurns: 0, turnsStarted:0, expiresAt:Date.now()+spec.timeoutMs };
      } else {
        if (!fs.existsSync(file)) fail("SESSION_NOT_FOUND");
        record = JSON.parse(fs.readFileSync(file, "utf8"));
        if (JSON.stringify(record.binding) !== JSON.stringify(binding)) fail("SESSION_BINDING_MISMATCH");
        if (!uuid.test(record.sessionId) || record.status !== (spec.action === "recover" ? "INTERRUPTED" : "READY"))
          fail("SESSION_NOT_RESUMABLE");
      }
      if (!Number.isSafeInteger(record.turnsStarted) || !Number.isSafeInteger(record.expiresAt)) fail("SESSION_REQUIRES_NEW_RUN");
      if (record.turnsStarted>=scope.maxTurns) fail("SESSION_TURN_LIMIT");
      const remaining=Math.min(spec.timeoutMs,record.expiresAt-Date.now());
      if (remaining<1) fail("SESSION_DEADLINE");
      const prior = record.sessionId;
      const adapter = this.makeAdapter(prior, identity.executable);
      record.status = "RUNNING";
      record.turnsStarted++;
      save(file, record);
      const abort = () => { void adapter.cancel(spec.taskId).catch(() => {}); };
      try {
        const pending = adapter.runTask({ taskId: spec.taskId, prompt, cwd: workspace, timeoutMs: remaining },
          { [HOST_BRIDGE_DISPATCH]: true, taskId: spec.taskId, requirements: ["structured_response"] });
        signal?.addEventListener("abort", abort, { once: true });
        if (signal?.aborted) abort();
        const result = await pending;
        const meta = result.metadata || {};
        const clean = meta.cleanup?.complete === true && meta.cleanup.rootObserved === true && meta.cleanup.residuals?.length === 0;
        const returned = meta.runtimeThreadId;
        const events = Array.isArray(meta.events) ? meta.events : [];
        const stream = meta.sessionStream;
        const toolFree = stream?.closed === true && stream.malformed === 0 && stream.unexpected === 0 && stream.events === events.length
          && events.every(e => e && eventKind(e) !== "unexpected");
        const starts = events.filter(e => e?.type === "thread.started");
        const lifecycle = events.filter(e => ["thread.started","turn.started","turn.completed"].includes(e?.type));
        const ordered = lifecycle.map(e => e.type).join(",") === "thread.started,turn.started,turn.completed" &&
          events.at(-1)?.type === "turn.completed";
        const messages = events.filter(e => e?.type === "item.completed" && e.item?.type === "agent_message");
        const trust = clean && toolFree && Date.now()<=record.expiresAt && result.status === "SUCCESS" && meta.sandbox === "read-only" && meta.exitCode === 0
          && !meta.exitSignal && uuid.test(returned || "") && (!prior || returned === prior)
          && ordered && starts[0]?.thread_id === returned && events.indexOf(messages.at(-1))>events.indexOf(lifecycle[1])
          && messages.at(-1)?.item?.text === result.output && Boolean(result.output?.trim());
        if (trust) {
          record.status = "READY";
          record.sessionId = returned;
          record.completedTurns++;
        } else {
          const canRecover = result.status === "CANCELLED" && clean && toolFree && prior && meta.sandbox === "read-only"
            && starts.length <= 1 && (!starts.length || starts[0].thread_id === prior) && (!returned || returned === prior);
          record.status = canRecover ? "INTERRUPTED" : "INVALID";
        }
        save(file, record);
        if (trust) return result;
        if (result.status === "SUCCESS") return { ...result, output: "", artifacts:[], status: "ERROR", error: { code: "SESSION_TERMINAL_UNVERIFIED" } };
        return { ...result, output:"", artifacts:[] };
      } catch (error) {
        record.status = "INVALID";
        save(file, record);
        throw error;
      } finally { signal?.removeEventListener("abort", abort); }
    } finally { fs.closeSync(fd); fs.unlinkSync(lock); }
  }
}

module.exports = { CodexTaskSession, watchJsonLines };
