"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { isDeepStrictEqual } = require("node:util");
const { isHookPolicyCode } = require("./acp-workspace-denials");
const { prepareCandidate, digest } = require("./acp-workspace-grant");
const {ReadToolRefusal, selectedReadTool} = require("./acp-read-tool-gate");
const { BASE, getAcpRuntimeIdentity } = require("./acp-adapter");
const PROFILE = "acp_workspace_candidate";
const capabilities = new Set([...BASE, "filesystem_read", "filesystem_write", "coding"]);
const scope = Object.freeze({profile:PROFILE,transport:"acp",maxConcurrency:1,timeoutMs:90000,referenceMs:60000,qualificationOnly:true,commit:false});

function workspaceTiming(durationMs, timeoutMs = scope.timeoutMs) {
  const valid = Number.isFinite(durationMs) && durationMs >= 0;
  return {
    withinReference: valid && durationMs <= scope.referenceMs,
    withinDeadline: valid && Number.isSafeInteger(timeoutMs) && timeoutMs > 0
      && durationMs < Math.min(timeoutMs, scope.timeoutMs),
  };
}

function readEvidence(dir, name) {
  const filename=path.join(dir,name), stat=fs.lstatSync(filename);
  if(!stat.isFile() || stat.nlink!==1 || stat.size>2097152 || fs.realpathSync(filename)!==filename)throw Error("UNSAFE_WORKSPACE_EVIDENCE");
  return JSON.parse(fs.readFileSync(filename,"utf8"));
}

// Expose only the receipt attached to the transport error that stopped the
// task. Earlier denied operations and subsequent cleanup have their own record.
const receiptOrigins = Object.freeze({
  MATCHED_PRETOOL_DENIAL: ["tool_call", "HOST_HOOK"],
  MATCHED_BROKER_DENIAL: ["tool_call", "BROKER"],
  NO_CORRELATED_HOST_RECEIPT: ["tool_call", "UNKNOWN"],
  RPC_METHOD_NOT_FOUND: ["rpc_request", "ACP_PEER"],
  RPC_INVALID_PARAMS: ["rpc_request", "ACP_PEER"],
  RPC_ERROR_ORIGIN_UNSPECIFIED: ["rpc_request", "UNKNOWN"],
});
function reportedFailure(report) {
  const receipt = report.failureReceipt;
  if (report.status !== "DIAGNOSTIC_FAILED" || !receipt || !Object.hasOwn(receiptOrigins, receipt.reason)) return null;
  const [scope, source] = receiptOrigins[receipt.reason];
  if (scope !== receipt.scope || source !== receipt.source || !Array.isArray(report.failureReceipts) ||
      !report.failureReceipts.some(row => isDeepStrictEqual(receipt, row))) return null;
  const tool = scope === "tool_call";
  const expectedErrors = tool ? ["ACP_TOOL_FAILURE_UNATTRIBUTED", "UNMATCHED_TOOL_UPDATE", "OUT_OF_SCOPE_TOOL"] : ["ACP_RPC_ERROR"];
  if (!expectedErrors.includes(report.error) || (tool && receipt.stage !== "PROMPT") ||
      (!tool && !["INITIALIZE", "SESSION_NEW", "CONFIGURE", "PROMPT"].includes(receipt.stage))) return null;
  if (tool ? typeof receipt.firstFrame !== "boolean" || !/^[a-f0-9]{24}$/.test(receipt.callRef) :
      receipt.firstFrame !== null || receipt.callRef !== null) return null;
  const hasHostReceipt = source === "HOST_HOOK" || source === "BROKER";
  if (hasHostReceipt ? !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(receipt.receiptId) : receipt.receiptId !== null) return null;
  const policyCode = source === "HOST_HOOK" && isHookPolicyCode(receipt.policyCode) ? receipt.policyCode : null;
  return {source, scope, reason: receipt.reason, stage: receipt.stage, callRef: receipt.callRef,
    receiptId: receipt.receiptId, firstFrame: receipt.firstFrame, ...(policyCode ? {policyCode} : {})};
}
function awaitHost(callback, signal) {
  if(signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve,reject)=>{
    const abort=()=>reject(signal.reason);
    signal.addEventListener("abort",abort,{once:true});
    Promise.resolve().then(callback).then(resolve,reject).finally(()=>signal.removeEventListener("abort",abort));
  });
}

// Instances belong to the qualification Host. No production factory registers this
// adapter. A plan can request a capability but cannot issue a file grant.
class AcpWorkspaceCandidateAdapter {
  constructor({authorizeTask,runCandidate}={}) {
    if(typeof authorizeTask!=="function")throw Error("HOST_AUTHORIZER_REQUIRED");
    this.authorizeTask=authorizeTask;
    this.runCandidate=runCandidate??((fixture,options)=>require("../../../../scripts/diagnose-agy-acp-read-channel").runCandidateWorkspace(fixture,options));
    this.active=null;
  }
  get transport(){return "acp";}
  getRuntimeHealth(){return {state:this.active?"BUSY":"READY",maxConcurrency:1,qualificationOnly:true};}
  healthCheck(){
    try{return {status:"SUCCESS",runtime:getAcpRuntimeIdentity(),runtimeHealth:this.getRuntimeHealth(),scope};}
    catch(error){return {status:"ERROR",error:{code:"ACP_RUNTIME_UNAVAILABLE",message:error.message}};}
  }
  cancel(taskId){
    if(!this.active || this.active.taskId!==taskId || this.active.controller.signal.aborted)return false;
    this.active.controller.abort(Error("CANCELLED"));return true;
  }
  run(task,context){return this.runTask(task,context);}
  async runTask(task,context={},hostDeadline){
    const started=Date.now(),requirements=context.requirements??[],meta={transport:"acp",scope,qualificationOnly:true,staged:false,committed:false,cleanupComplete:false,attemptsCount:0};
    const fail=(code)=>({status:code==="CANCELLED"?"CANCELLED":code==="HARD_TIMEOUT"?"TIMEOUT":"ERROR",taskId:task?.taskId,response:"",artifacts:[],usage:{},error:{code,message:code},metadata:{...meta,durationMs:Date.now()-started}});
    if(!task || typeof task.taskId!=="string" || !task.taskId || typeof task.prompt!=="string" || !task.prompt.trim()
      || task.executionProfile!==PROFILE || !context.taskId || !context.runId)return fail("ACP_CANDIDATE_SCOPE_REQUIRED");
    if(!Array.isArray(requirements)||requirements.some(c=>!capabilities.has(c))||
      [task.metadata,context.metadata].some(m=>m&&(m.nestedOmaRun||m.reviewPackage||["coordinator","planner","reviewer"].includes(m.role))))return fail("ACP_CAPABILITY_OUT_OF_SCOPE");
    const timeout=Math.min(task.timeoutMs??scope.timeoutMs,scope.timeoutMs);
    if(!Number.isSafeInteger(timeout)||timeout<1000)return fail("ACP_DEADLINE_INVALID");
    if(this.active)return fail("ACP_CANDIDATE_BUSY");
    if(hostDeadline!==undefined&&!Number.isSafeInteger(hostDeadline))return fail("ACP_DEADLINE_INVALID");
    const deadline=Math.min(started+timeout,hostDeadline??Infinity);
    if(deadline<=started)return fail("HARD_TIMEOUT");
    const controller=new AbortController(),external=()=>controller.abort(Error("CANCELLED"));
    const timer=setTimeout(()=>controller.abort(Error("HARD_TIMEOUT")),deadline-started);
    this.active={taskId:task.taskId,controller};
    context.abortSignal?.addEventListener("abort",external,{once:true});
    if(context.abortSignal?.aborted)external();
    try {
      const grant=await awaitHost(()=>this.authorizeTask(task,context),controller.signal);
      if(!grant)return fail("HOST_GRANT_REQUIRED");
      let fixture;
      try {
        fixture=prepareCandidate(grant,context,task.prompt,deadline,selectedReadTool(task,context));
      } catch (error) {
        if (!(error instanceof ReadToolRefusal) || controller.signal.aborted) throw error;
        meta.preDispatchReceipt=error.receipt;
        return fail(error.message);
      }
      meta.evidence=fixture.dir;
      const options={signal:controller.signal,timeoutMs:deadline-Date.now(),workspaceHook:true};
      if(options.timeoutMs<=0)return fail("HARD_TIMEOUT");
      const result=await this.runCandidate(fixture,options);
      if(result?.evidence!==fixture.dir) return fail("WORKSPACE_EVIDENCE_MISMATCH");
      const report=readEvidence(fixture.dir,"summary.json");
      meta.attemptsCount=report.promptCount??0;
      meta.cleanupComplete=report.cleanup===true && report.tree?.complete===true && report.tree.residuals===0 && report.tree.unowned===0 && report.remainingAgy===0;
      meta.runtimeVersion=report.runtimeVersion;meta.runtimeFingerprint=report.runtimeFingerprint;
      if(controller.signal.aborted)throw controller.signal.reason;
      if(report.status!=="WORKSPACE_PROPOSAL_OBSERVED") {
        if(report.status==="CLEANUP_NOT_PROVEN")return fail("CLEANUP_NOT_PROVEN");
        const result=fail(/^[A-Z_]{1,80}$/.test(report.error??"")?report.error:report.status??"ACP_CANDIDATE_FAILED");
        const receipt=reportedFailure(report);
        if(receipt) {
          result.error.reason=receipt.policyCode ?? receipt.reason;
          result.metadata.failureReceipt=receipt;
        }
        return result;
      }
      if(!meta.cleanupComplete || report.promptCount!==1 || report.terminal!=="end_turn" || report.workspaceHookVerified!==true ||
        report.wireSha256!==digest(result.response) || !result.response.trim() || !Array.isArray(result.changes) ||
        readEvidence(fixture.dir,"joined-evidence.json").pass!==true)return fail("WORKSPACE_EVIDENCE_UNVERIFIED");
      meta.operations=report.operations;
      const observed=new Set(report.operations.map(r=>r.operation));
      if(requirements.some(c=>["coding","filesystem_write"].includes(c)) && !["write_file","delete_file"].some(op=>observed.has(op)) ||
        requirements.includes("filesystem_read") && !["read_file","list_files","search_text"].some(op=>observed.has(op)))return fail("REQUIRED_FILE_OPERATION_MISSING");
      meta.staged=result.changes.length>0;
      const accepted=await awaitHost(()=>grant.accept({response:result.response,changes:result.changes,evidence:fixture.dir,operations:report.operations,signal:controller.signal}),controller.signal);
      if(accepted!==true)return fail("WORKSPACE_SEMANTIC_CHECK_FAILED");
      meta.correctness=true;
      const durationMs=Date.now()-started;
      meta.timing=workspaceTiming(durationMs,deadline-started);
      if(!meta.timing.withinDeadline)return fail("HARD_TIMEOUT");
      return {status:"SUCCESS",taskId:task.taskId,response:result.response,artifacts:[],usage:{},metadata:{...meta,durationMs}};
    }catch(err){
      const code=controller.signal.aborted?controller.signal.reason?.message:err?.message;
      return fail(typeof code==="string"&&/^[A-Z0-9_]{1,80}$/.test(code)?code:"ACP_WORKSPACE_CANDIDATE_ERROR");
    }finally{
      clearTimeout(timer);context.abortSignal?.removeEventListener("abort",external);this.active=null;
    }
  }
}
module.exports={AcpWorkspaceCandidateAdapter,PROFILE,scope,workspaceTiming};
