'use strict';

const path=require('node:path');
const {CodexProcessAdapter}=require('./adapter');
const {RuntimeAvailabilityGuard}=require('../../../mcp/runtime-availability-guard');
const {HOST_BRIDGE_DISPATCH}=require('../../capability/bridge-dispatch');
const {eligible}=require('../../../plan/agy-text-policy');
const {validId,validLevel}=require('../../../plan/codex-text-policy');

function scopedAdapter(base,selection,onLaunch) {
  const {model,thoughtLevel}=selection;
  if(!validId(model)||(thoughtLevel!==null&&!validLevel(thoughtLevel))) throw Error('INVALID_CODEX_SELECTION');
  // A fresh environment per task. Cancellation and failed cleanup must remain
  // visible to the registered runtime, including across registry reloads.
  const adapter=new CodexProcessAdapter({
    executable:base.executable,killTree:base.killTree,supervisorFactory:base.supervisorFactory,
    env:{...base.env,OMA_CODEX_MODEL:model,OMA_CODEX_REASONING_EFFORT:thoughtLevel||''},
    spawn(bin,args,options){
      const flags=args.slice(0,-1);
      const modelIndex=flags.indexOf('-m');
      const effort=flags.find(x=>x.startsWith('model_reasoning_effort='));
      const wanted=thoughtLevel?'model_reasoning_effort='+JSON.stringify(thoughtLevel):undefined;
      if(modelIndex<0 || flags[modelIndex+1]!==model || wanted!==effort) throw Error('CODEX_ARGUMENT_MISMATCH');
      const child=base.spawn(bin,args,options);
      child.once('spawn',()=>onLaunch({model,thoughtLevel}));
      return child;
    }
  });
  adapter.active=base.active;
  return adapter;
}

class CodexTaskGuard extends RuntimeAvailabilityGuard {
  constructor(base,store) {
    super({agentId:'codex',directory:path.dirname(base.file),adapter:base.adapter});
    this.store=store;
    this.supportsSessionContract=base.supportsSessionContract;
    this.supportsAnalysisContract=base.supportsAnalysisContract;
  }
  async runTask(task,ctx={}){
    if(!ctx[HOST_BRIDGE_DISPATCH] || ctx.agentId!=='codex' || !ctx.runId) return super.runTask(task,ctx);
    const run=this.store.getRun(ctx.runId);
    const row=run?.resolvedPlan?.tasks.find(t=>t.taskId===ctx.taskId);
    const selected=row?.resolvedAssignment?.codex;
    // Tool jobs used to inherit the CLI's implicit default, which may be outside model/list.
    if(!selected){
      if(this.adapter.env.OMA_CODEX_MODEL?.trim()||run?.status!=='RUNNING'||row?.resolvedAssignment?.resolvedAgent!=='codex'||
          task.metadata?.originalTaskId!==ctx.taskId||run.resolvedPlan.planId!==task.metadata?.planId||
          !ctx.requirements?.some(k=>['command','filesystem_write','coding','repo_analysis','filesystem_read'].includes(k))||
          task.metadata?.testContract||ctx.requirements.includes('test_execution'))return super.runTask(task,ctx);
      const catalog=require('../../../mcp/codex-catalog');
      this.inventory??=catalog.makeCatalog(this.adapter);
      let info;
      try{info=await this.inventory();}catch{return {status:'ERROR',output:'',error:{code:'CODEX_CATALOG_UNAVAILABLE',message:'Cannot confirm an available CLI model'}};}
      const choice=info.models.find(m=>m.id===info.defaultModel)||info.models[0];
      const effort=this.adapter.env.OMA_CODEX_REASONING_EFFORT?.trim()||null;
      if(!choice||effort&&!choice.levels.includes(effort))return {status:'ERROR',output:'',error:{code:'CODEX_MODEL_UNAVAILABLE',message:'No compatible CLI model'}};
      return this.runSelected(task,ctx,{model:choice.id,thoughtLevel:effort});
    }
    const meta=task.metadata;
    if(run.status!=='RUNNING' || row.resolvedAssignment.resolvedAgent!=='codex' ||
      !eligible(row) || meta?.originalTaskId!==ctx.taskId || run.resolvedPlan.planId!==meta.planId ||
      !eligible({...task,...meta,requires:ctx.requirements}) || meta.nestedOmaRun || meta.reviewPackage || meta.resolvedExecutionProfile)
      return {status:'ERROR',output:'',error:{code:'CODEX_ASSIGNMENT_MISMATCH',message:'Invalid Codex text assignment'}};
    return this.runSelected(task,ctx,selected);
  }
  async runSelected(task,ctx,selected){
    let launched=null;
    const adapter=scopedAdapter(this.adapter,selected,value=>{launched=value;});
    const guard=new RuntimeAvailabilityGuard({agentId:'codex',directory:path.dirname(this.file),adapter});
    const result=await guard.runTask(task,ctx);
    if(launched)require('../../../mcp/codex-catalog').refused(this.adapter,launched.model,result);
    return {...result,metadata:{...result.metadata,codexLaunch:launched}};
  }
}

function installCodexText(gateway){
  const entry=gateway.runtimeRegistry?.resolve?.('codex');
  const base=entry?.adapter;
  if(!(base instanceof RuntimeAvailabilityGuard) || !(base.adapter instanceof CodexProcessAdapter)
    || !gateway.planHost?.dispatchPolicy || !gateway.planHost.runStore)return;
  if(!(base instanceof CodexTaskGuard))entry.adapter=new CodexTaskGuard(base,gateway.planHost.runStore);
  else base.store=gateway.planHost.runStore;
  gateway.planHost.dispatchPolicy.automaticCodexText=true;
  return base.adapter;
}
module.exports={installCodexText,scopedAdapter};
