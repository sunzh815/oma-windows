"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");
const { resolveAntigravityExecutable } = require("../../../antigravity-executable");
const { executeTurn, withSessionLease, validId, onlyVerifiedConsoleCleanup } = require("./acp-session-wire");
const { VERSION, FINGERPRINT } = require("./acp-client");
const { scope, normalizeSessionContract, sessionScopeAllowed } = require("../../../execution/session-contract");
const { HOST_BRIDGE_DISPATCH } = require("../../capability/bridge-dispatch");

const hash = value => createHash("sha256").update(value).digest("hex");
function reject(code) { throw Object.assign(new Error(code), { code }); }
function store(file, record) {
  const next = file + "." + randomUUID() + ".tmp";
  fs.writeFileSync(next, JSON.stringify(record), { flag: "wx", mode: 0o600 });
  try { fs.renameSync(next, file); } finally { fs.rmSync(next, {force:true}); }
}
function contains(parent, target) {
  const rel = path.relative(parent, target);
  return !rel || (!path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + path.sep));
}

class AgyAcpTaskSession {
  constructor({stateRoot, wire = executeTurn, lease = withSessionLease, identify = resolveAntigravityExecutable}) {
    if (!path.isAbsolute(stateRoot || "")) reject("SESSION_STATE_ROOT_REQUIRED");
    fs.mkdirSync(stateRoot, { recursive: true });
    this.stateRoot = fs.realpathSync(stateRoot);
    this.wire = wire;
    this.lease = lease;
    this.identify = identify;
  }

  async turn(spec, prompt, {signal, onPromptActive} = {}) {
    if (!spec || !["start","resume","recover"].includes(spec.action) || spec.owner !== "antigravity"
      || [spec.runId,spec.taskId].some(x => typeof x !== "string" || !x.trim() || x.length > 512)
      || !path.isAbsolute(spec.workspace || "") || !Number.isSafeInteger(spec.deadline)
      || Object.keys(spec).some(k => !["action","owner","runId","taskId","workspace","deadline"].includes(k))) reject("SESSION_HOST_SCOPE_INVALID");
    if (!prompt || typeof prompt !== "string" || !prompt.trim() || Buffer.byteLength(prompt) > 32768) reject("SESSION_PROMPT_INVALID");
    const now = Date.now();
    if (spec.deadline <= now || spec.deadline > now + scope.maxDurationMs) reject("SESSION_DEADLINE");
    if (signal?.aborted) return {status:"CANCELLED", error:{code:"SESSION_CANCELLED_BEFORE_START"}};
    const workspace = fs.realpathSync(spec.workspace);
    if (!fs.statSync(workspace).isDirectory() || contains(workspace,this.stateRoot) || contains(this.stateRoot,workspace)) reject("SESSION_STATE_REQUIRES_SEPARATE_DIRECTORY");
    const {executable}=this.identify();
    if (!path.isAbsolute(executable || "")) reject("SESSION_BINARY_MISSING");
    // executeTurn hashes the bytes immediately before each spawn and verifies the
    // advertised release before creating/loading a session. Local denials need no binary read.
    const binding = {runId:spec.runId,taskId:spec.taskId,owner:spec.owner,workspace,version:VERSION,fingerprint:FINGERPRINT,executable};
    // Neither the external task nor the model supplies the provider id or child cwd.
    const key = hash(JSON.stringify([spec.runId,spec.taskId]));
    const file = path.join(this.stateRoot,key+".json");
    return this.lease(async () => {
      let record;
      if (spec.action === "start") {
        if (fs.existsSync(file)) reject("SESSION_ALREADY_EXISTS");
        record = {binding,status:"NEW",id:null,startedTurns:0,deadline:spec.deadline,
          launch:fs.mkdtempSync(path.join(this.stateRoot,"empty-"))};
      } else {
        if (!fs.existsSync(file)) reject("SESSION_NOT_FOUND");
        record = JSON.parse(fs.readFileSync(file,"utf8"));
        if (JSON.stringify(record.binding) !== JSON.stringify(binding)) reject("SESSION_BINDING_MISMATCH");
        if (record.status === "INTERRUPTED" && spec.action !== "recover") reject("SESSION_EXPLICIT_RECOVERY_REQUIRED");
        if (!validId(record.id) || record.status !== (spec.action === "recover" ? "INTERRUPTED" : "READY")) reject("SESSION_NOT_RESUMABLE");
      }
      const deadline = Math.min(spec.deadline,record.deadline);
      if (deadline <= Date.now()) reject("SESSION_DEADLINE");
      if (record.startedTurns >= scope.maxTurns) reject("SESSION_TURN_LIMIT");
      if (!contains(this.stateRoot,fs.realpathSync(record.launch)) || fs.readdirSync(record.launch).length) reject("SESSION_LAUNCH_NOT_EMPTY");
      const prior = record.id;
      record.status = "RUNNING"; record.startedTurns++; store(file,record);
      const wirePrompt = "Text-only task. Do not use any tool, file, command, or other session.\n\n"+prompt;
      try {
        const result = await this.wire({executable,workspace:record.launch,ownedId:prior,
          prompt:wirePrompt,deadline,signal,onPromptActive});
        const report = result.report;
        const clean = report.cleanup && report.processTree?.observed > 0 && !report.processTree.errors && !report.processTree.residuals &&
          report.processTree.firstEmpty === true && report.processTree.secondEmpty === true && onlyVerifiedConsoleCleanup(report) && !report.processTree.unowned && report.toolEvents === 0 && report.authEvents === 0 &&
          fs.readdirSync(record.launch).length === 0;
        const valid = clean && Date.now() <= deadline && result.status === "SUCCESS" && report.trustedTerminal === true &&
          report.stopReason === "end_turn" && validId(result.id) && (!prior || prior === result.id) && report.ownedIdHash === hash(result.id);
        const interrupted = clean && Date.now() <= deadline && prior && report.cancelSent && report.cancelTerminal &&
          report.stopReason === "cancelled" && report.ownedIdHash === hash(prior) && result.status === "CANCELLED";
        record.status = valid ? "READY" : interrupted ? "INTERRUPTED" : "INVALID";
        if (valid) record.id = result.id;
        store(file,record);
        const status = valid ? "SUCCESS" : interrupted ? "CANCELLED" : Date.now()>deadline || result.status==="TIMEOUT" ? "TIMEOUT" : "ERROR";
        return {status,output:valid?result.output:"",error:valid?null:{code:report.error || (interrupted?"CANCELLED":"SESSION_TURN_UNVERIFIED")},
          metadata:{sessionStatus:record.status,sessionHash:report.ownedIdHash,receipt:report,runtimeVersion:VERSION,historyReinjected:false}};
      } catch (e) {record.status="INVALID";store(file,record);throw e;}
    });
  }
}

function createAcpSessionCandidate(options) {
  const active = new Map();
  return {
    supportsSessionContract:true,
    async runTask(task,context={}) {
      if (!context[HOST_BRIDGE_DISPATCH] || context.agentId !== "antigravity" || typeof context.runId!=="string" || !context.taskId ||
        !sessionScopeAllowed({...task.metadata,requirements:context.requirements,executionProfile:task.executionProfile}) ||
        task.metadata?.nestedOmaRun || task.metadata?.reviewPackage || task.metadata?.resolvedExecutionProfile) reject("SESSION_HOST_SCOPE_REQUIRED");
      const {followUps} = normalizeSessionContract(task.metadata?.sessionContract);
      const timeout = task.timeoutMs ?? scope.maxDurationMs;
      if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > scope.maxDurationMs) reject("SESSION_DEADLINE");
      const deadline = Date.now()+timeout;
      const spec = {runId:context.runId,taskId:context.taskId,owner:context.agentId,workspace:task.cwd,deadline};
      if (active.size) reject("SESSION_SERIAL_ONLY");
      const controller = new AbortController();
      active.set(task.taskId,controller);
      const abort = () => controller.abort();
      context.abortSignal?.addEventListener("abort",abort,{once:true});
      if (context.abortSignal?.aborted) abort();
      const sessionTurns=[];
      try {
        let result;
        for(const prompt of [task.prompt,...followUps]){
          // Re-read Host state before each turn, including on a new adapter instance.
          const service = new AgyAcpTaskSession(options);
          result=await service.turn({...spec,action:sessionTurns.length?"resume":"start"},prompt,{signal:controller.signal});
          sessionTurns.push({status:result.status,...result.metadata?.receipt});
          if(result.status!=="SUCCESS") break;
        }
        return {...result,metadata:{...result.metadata,sessionTurns}};
      } finally {active.delete(task.taskId);context.abortSignal?.removeEventListener("abort",abort);}
    },
    cancel(id){const current=active.get(id);if(!current)return false;current.abort();return true;}
  };
}
module.exports={AgyAcpTaskSession,createAcpSessionCandidate};
