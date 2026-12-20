"use strict";
const fs = require("node:fs"), path = require("node:path"), crypto = require("node:crypto");
const { AntigravityProcessAdapter, getAntigravityRuntimeIdentity } = require("../../../antigravity-process-adapter.js");
const { AgyRuntimeJobManager } = require("./runtime-job-manager.js");
const { listAgyProcesses } = require("./state-metadata.js");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const digest = value => crypto.createHash("sha256").update(value).digest("hex");
const fail = code => { throw Object.assign(new Error(code), { code }); };
function lifecyclePassed(o) {
  const s = o.snapshot;
  return s.status === "COMPLETED" && s.result?.raw?.status === "SUCCESS" && s.lifecycle?.trustedTerminalResult === true
    && ["NATURAL_EXIT", "HOST_TERMINATED_AFTER_VALID_RESULT"].includes(s.lifecycle.outcome)
    && (s.exit?.exitCode === 0 && !s.exit?.signal || s.exit?.exitCode === null && s.exit?.signal === "SIGTERM" && s.lifecycle.outcome === "HOST_TERMINATED_AFTER_VALID_RESULT")
    && o.settled && o.residualInventories.length >= 2 && o.residualInventories.every(x => x.processes.length === 0)
    && !s.cleanup?.forced && s.cleanup?.warnings?.length === 0 && s.authEvidence?.length === 0 && s.toolInvocationEvents?.length === 0;
}
function prepareSessionAgent(launch) {
  const dir = path.join(launch, ".agents/agents/oma-persistent-session"); fs.mkdirSync(dir, { recursive: true });
  const text = "---\nname: oma-persistent-session\ndescription: Host-bound task-local tool-free session\nmainAgent: true\nsubagent: false\nexcludeDefaultComponents: true\ninheritCustomizations: false\ninheritMcp: false\ncommandExecutionPolicy: off\ntools: []\nskills: []\nplugins: []\n---\n\n# System Prompt\nUse no tools, files, commands, subagents, or network requests. Work only on the Host-provided text within this conversation. Never infer or retrieve another conversation. Return the requested structured answer only.\n";
  const file = path.join(dir, "agent.md");
  if (fs.existsSync(file) && fs.readFileSync(file, "utf8") !== text) fail("SESSION_PROFILE_CONFLICT");
  if (!fs.existsSync(file)) fs.writeFileSync(file, text, { flag: "wx" });
  return { file, hash: digest(text) };
}
// Host-owned session routing. Opt-in; it does not grant persistent_session capability.
class PersistentSessionAdapter {
  constructor({ root = process.cwd(), stateRoot, baseAdapter, authorizeTask, identityProvider = getAntigravityRuntimeIdentity, processInventory = listAgyProcesses, managerFactory } = {}) {
    if (!stateRoot || !path.isAbsolute(stateRoot)) fail("SESSION_HOST_STATE_REQUIRED");
    this.root = root; this.stateRoot = path.resolve(stateRoot); fs.mkdirSync(this.stateRoot, { recursive: true });
    this.base = baseAdapter || new AntigravityProcessAdapter({ root }); this.authorizeTask = authorizeTask;
    this.identityProvider = identityProvider; this.processInventory = processInventory;
    this.managerFactory = managerFactory || (() => new AgyRuntimeJobManager({ root, workRoot: path.join(this.stateRoot, "jobs") }));
    this.active = new Map(); this.reserved = false;
  }
  healthCheck() { return this.base.healthCheck(); }
  getRuntimeHealth() { return this.base.getRuntimeHealth(); }
  async cancel(id) { const active = this.active.get(id); return active ? active.manager.cancel(active.jobId) : this.base.cancel(id); }
  async runTask(task, context = {}) {
    if (task.executionProfile !== "persistent_session_tool_free") return this.base.runTask(task, context);
    if (this.reserved) fail("SESSION_SERIAL_ONLY");
    // Reserve before any await, including the Host authorization callback.
    this.reserved = true;
    let lock, record, file, startedHere = false;
    try {
      const spec = await this.authorizeTask?.(task, context);
      if (!spec || typeof spec.ownerTaskId !== "string" || !spec.ownerTaskId || typeof spec.runId !== "string" || !spec.runId || !path.isAbsolute(spec.workspace || "")) fail("SESSION_HOST_AUTHORIZATION_REQUIRED");
      const workspace = fs.realpathSync(spec.workspace);
      const relative = path.relative(workspace, this.stateRoot);
      if (!relative || !relative.startsWith(".." + path.sep) && relative !== ".." && !path.isAbsolute(relative)) fail("SESSION_STATE_INSIDE_WORKSPACE");
      const profile = prepareSessionAgent(workspace), identity = this.identityProvider();
      if (!identity.runtimeFingerprint || !identity.runtimeVersion) fail("SESSION_RUNTIME_IDENTITY_REQUIRED");
      const binding = { runId: spec.runId, ownerTaskId: spec.ownerTaskId, workspace, runtimeVersion: identity.runtimeVersion, runtimeFingerprint: identity.runtimeFingerprint, profileHash: profile.hash };
      const bindingHash = digest(JSON.stringify(binding));
      const timeoutMs = task.timeoutMs ?? 90000;
      if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 90000) fail("SESSION_DEADLINE_INVALID");
      if (typeof task.prompt !== "string" || !task.prompt.trim() || Buffer.byteLength(task.prompt) > 32768) fail("SESSION_PROMPT_INVALID");
      if (context.abortSignal?.aborted) return { status: "CANCELLED", error: { code: "CANCELLED_BEFORE_START" } };
      if ((await this.processInventory()).length) fail("AGY_PROCESS_BUSY");
      // Cross-instance lease: stale locks never automatically admit another process.
      try { lock = fs.openSync(path.join(this.stateRoot, "active.lock"), "wx"); } catch { fail("SESSION_HOST_BUSY_OR_RECOVERY_REQUIRED"); }
      if (spec.sessionHandle !== undefined) {
        if (!UUID.test(spec.sessionHandle)) fail("SESSION_HANDLE_INVALID");
        file = path.join(this.stateRoot, spec.sessionHandle + ".json");
        if (!fs.existsSync(file)) fail("SESSION_NOT_FOUND");
        record = JSON.parse(fs.readFileSync(file, "utf8"));
        if (record.bindingHash !== bindingHash || JSON.stringify(record.binding) !== JSON.stringify(binding)) fail("SESSION_BINDING_MISMATCH");
        if (!["READY", "INTERRUPTED"].includes(record.status) || !UUID.test(record.conversationId || "")) fail("SESSION_NOT_RESUMABLE");
        if (record.status === "INTERRUPTED" && spec.resumeInterrupted !== true) fail("SESSION_EXPLICIT_RECOVERY_REQUIRED");
      } else {
        record = { version: 1, sessionHandle: crypto.randomUUID(), binding, bindingHash, conversationId: null, status: "NEW", turns: 0 };
        file = path.join(this.stateRoot, record.sessionHandle + ".json");
      }
      const priorId = record.conversationId;
      record.status = "RUNNING"; this.save(file, record); startedHere = true;
      const manager = this.managerFactory(), args = ["--disable-slash-commands", "--agent", "oma-persistent-session", "--add-dir", workspace];
      if (priorId) args.push("--conversation", priorId);
      const job = manager.startDiagnostic({ taskId: task.taskId, prompt: task.prompt, cwd: workspace, hardDeadlineMs: timeoutMs, invocationArgs: args, sessionMode: priorId ? "explicit_resume" : "fresh" });
      this.active.set(task.taskId, { manager, jobId: job.jobId });
      const abort = () => void manager.cancel(job.jobId); context.abortSignal?.addEventListener("abort", abort, { once: true });
      if (context.abortSignal?.aborted) abort();
      let observed;
      try { observed = await manager.waitForSettled(job.jobId); } finally { context.abortSignal?.removeEventListener("abort", abort); }
      const s = observed.snapshot, returnedId = s.result?.raw?.conversation_id;
      const passed = lifecyclePassed(observed) && UUID.test(returnedId || "") && (!priorId || priorId === returnedId);
      if (passed) { record.conversationId = returnedId; record.status = "READY"; record.turns++; }
      else record.status = s.status === "CANCELLED" && priorId && observed.settled && observed.residualInventories.length >= 2 && observed.residualInventories.every(x => !x.processes.length)
        && !s.cleanup?.forced && !s.cleanup?.warnings?.length && s.authEvidence?.length === 0 && s.toolInvocationEvents?.length === 0 ? "INTERRUPTED" : "INVALID";
      record.lastJobId = job.jobId; record.updatedAt = new Date().toISOString(); this.save(file, record);
      return { status: passed ? "SUCCESS" : s.status === "CANCELLED" ? "CANCELLED" : s.status === "HARD_TIMEOUT" ? "TIMEOUT" : "ERROR", response: s.result?.response || "",
        error: passed ? null : { code: returnedId && priorId && returnedId !== priorId ? "SESSION_ID_CHANGED" : s.error?.code || "SESSION_EXECUTION_FAILED" },
        metadata: { sessionHandle: record.sessionHandle, sessionStatus: record.status, conversationId: record.conversationId, bindingHash, historyReinjected: false, jobId: job.jobId, evidence: observed } };
    } catch (error) {
      // Failed authorization/binding checks must not mutate another task's record.
      if (startedHere && record?.status === "RUNNING" && file) { record.status = "RECOVERY_REQUIRED"; this.save(file, record); }
      throw error;
    } finally {
      if (lock !== undefined) { fs.closeSync(lock); fs.unlinkSync(path.join(this.stateRoot, "active.lock")); }
      this.active.delete(task.taskId); this.reserved = false;
    }
  }
  save(file, record) {
    const temporary = file + "." + crypto.randomUUID() + ".tmp";
    fs.writeFileSync(temporary, JSON.stringify(record, null, 2), { flag: "wx" }); fs.renameSync(temporary, file);
  }
}
module.exports = { PersistentSessionAdapter, lifecyclePassed, prepareSessionAgent };
