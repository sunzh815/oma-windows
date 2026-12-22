'use strict';
// Routing applies only to explicitly admitted, tool-free OMA text tasks.
// Keep the existing registered adapter for every privileged operation.
const path = require('node:path');
const fs = require('node:fs');
const {isDeepStrictEqual:same} = require('node:util');
const {RuntimeAvailabilityGuard} = require('../../../mcp/runtime-availability-guard');
const {HOST_BRIDGE_DISPATCH} = require('../../capability/bridge-dispatch');
const {eligible,levels} = require('../../../plan/agy-text-policy');
const {assessToolFreeObservability} = require('../../../workflow/tool-free-review');
const {runAgyText,FINGERPRINT} = require('./adaptive-acp-client');
const {configurationBinding,TEXT_PROFILE,getAcpRuntimeIdentity} = require('./acp-adapter');
const {AgyRuntimeHealth,isAgyAuthFailure} = require('./runtime-health');
const root = path.resolve(__dirname,'../../../..');
const deny = code => ({status:'ERROR',response:'',error:{code,message:code},metadata:{transport:'acp'}});

class SelectedText {
  constructor(base) {
    this.base=base;
    this.transport='acp';
    this.active=new Map();
    this.health=new AgyRuntimeHealth({stateFile:path.join(root,'work/runtime-health/antigravity-acp.json')});
  }
  cancel(id) {
    const c=this.active.get(id);
    if(!c || c.signal.aborted) return false;
    c.abort();
    return true;
  }
  async runTask(task,ctx) {
    const {model,thoughtLevel}=ctx.selection;
    if (typeof model!=='string' || !/^[a-zA-Z0-9_.:-]{1,128}$/.test(model) || (thoughtLevel!==null && !levels.includes(thoughtLevel)) ||
        !ctx[HOST_BRIDGE_DISPATCH] || ctx.agentId!=='antigravity' ||
        !eligible({...task,role:task.metadata?.role,requires:ctx.requirements}) ||
        task.metadata?.nestedOmaRun || task.metadata?.workerContract || task.metadata?.reviewPackage ||
        this.base.transportForTask(task,ctx)!=='acp') return deny('AGY_TEXT_ONLY');
    if(this.active.size || !this.health.canDispatch())return deny('AGY_TEXT_UNAVAILABLE');
    const controller=new AbortController();
    const abort=()=>controller.abort();
    this.active.set(task.taskId,controller);
    ctx.abortSignal?.addEventListener('abort',abort,{once:true});
    if(ctx.abortSignal?.aborted) abort();
    this.health.markActive();
    try {
      const before=configurationBinding();
      const health=await this.base.healthCheck();
      if(!health?.transportHealth?.acp?.available) throw Error('AGY_TEXT_ROUTE_UNAVAILABLE');
      const identity=getAcpRuntimeIdentity({profile:TEXT_PROFILE.scope.profile});
      const sessionConfig=thoughtLevel ? {model,thought_level:thoughtLevel} : {model};
      const requiredSessionConfig={...sessionConfig,mode:'default'};
      const result=await runAgyText({
        executable:identity.executable,expectedFingerprint:FINGERPRINT,sessionConfig,requiredSessionConfig,
        includeDefaultCustomizations:false,signal:controller.signal,prompt:task.prompt,
        timeoutMs:task.timeoutMs,explicitTimeout:this.explicitTimeout,runId:ctx.runId,taskId:ctx.taskId,auditResponse:true,
        workRoot:path.join(root,'work/agent-workspaces/antigravity-acp')
      });
      if(!same(before,configurationBinding())) throw Error('ACP_CONFIG_CHANGED_DURING_TASK');
      const meta=result.metadata;
      if(result.status!=='SUCCESS') {
        const code=result.error?.code;
        if(['AUTH_REQUIRED','SESSION_INVALID','INTERACTIVE_INPUT_REQUIRED','PERMISSION_REQUIRED'].includes(code))
          result.error={...result.error,code:'AGY_'+code};
        if(isAgyAuthFailure(result.error)) this.health.markAuthBlocked(result.error);
        else this.health.markDegraded(result.error);
        return {...result,metadata:{...meta,transport:'acp'}};
      }
      const proof=JSON.parse(fs.readFileSync(path.join(meta.evidence,'result.json'),'utf8'));
      const options=proof.sessionConfigEffective;
      if(proof.status!=='SUCCESS' || !proof.cleanupComplete || !meta.settled ||
          !meta.lifecycle?.trustedTerminalResult || !assessToolFreeObservability(meta.observability).passed ||
          !Object.entries(requiredSessionConfig).every(([k,v])=>options?.find(o=>o.id===k)?.currentValue===v))
        throw Error('AGY_SESSION_NOT_CONFIRMED');
      this.health.markSuccess();
      return {...result,artifacts:[],usage:{},metadata:{...meta,transport:'acp',attemptsCount:1,
        effectiveModel:model,effectiveThoughtLevel:options.find(x=>x.id==='thought_level')?.currentValue??null,toolFree:{passed:true}}};
    } catch(error) {
      this.health.markDegraded(error);
      return deny(error.code || (/^[A-Z_]+$/.test(error.message)?error.message:'AGY_TEXT_EXECUTION_ERROR'));
    } finally {
      this.active.delete(task.taskId);
      ctx.abortSignal?.removeEventListener('abort',abort);
    }
  }
}

class AgyTaskGuard extends RuntimeAvailabilityGuard {
  constructor(base,store) {
    const settings={agentId:'antigravity',directory:path.dirname(base.file)};
    super({...settings,adapter:base.adapter});
    this.store=store;
    this.selected=new RuntimeAvailabilityGuard({...settings,adapter:new SelectedText(base)});
    this.supportsSessionContract=base.supportsSessionContract;
    this.supportsAnalysisContract=base.supportsAnalysisContract;
  }
  async runTask(task,ctx={}) {
    if (!ctx[HOST_BRIDGE_DISPATCH] || ctx.agentId!=='antigravity' || task.executionProfile ||
        !eligible({role:task.metadata?.role,requires:ctx.requirements})) return super.runTask(task,ctx);
    const run=this.store.getRun(ctx.runId);
    const row=run?.resolvedPlan?.tasks.find(t=>t.taskId===ctx.taskId);
    const selected=row?.resolvedAssignment?.agy;
    if (!selected) return super.runTask(task,ctx);
    if (run.status!=='RUNNING' || row.resolvedAssignment.resolvedAgent!=='antigravity' ||
        !eligible(row) || task.metadata.originalTaskId!==ctx.taskId ||
        run.resolvedPlan.planId!==task.metadata.planId) return deny('AGY_ASSIGNMENT_MISMATCH');
    return this.selected.runTask(task,{...ctx,selection:selected});
  }
  cancel(id) {
    return this.selected.adapter.cancel(id) || super.cancel(id);
  }
}
function installTextSelection(gateway) {
  const entry=gateway.runtimeRegistry?.resolve?.('antigravity');
  const base=entry?.adapter;
  if(!(base instanceof RuntimeAvailabilityGuard) || base.adapter?.textTransport!=='acp' ||
     !gateway.planHost?.dispatchPolicy || !gateway.planHost.runStore || gateway.capabilityRegistry?.agents?.antigravity?.runtime?.textRoute?.profile!==TEXT_PROFILE.scope.profile) return;
  if(!(base instanceof AgyTaskGuard)) entry.adapter=new AgyTaskGuard(base,gateway.planHost.runStore);
  else base.store=gateway.planHost.runStore;
  entry.adapter.selected.adapter.explicitTimeout=entry.defaults?.timeoutMs!=null || Boolean(process.env.OMA_EXECUTION_TIMEOUT_MS?.trim());
  gateway.planHost.dispatchPolicy.automaticAgyText=true;
}
module.exports={installTextSelection};
