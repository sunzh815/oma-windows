'use strict';
const {scope,eligible}=require('../plan/agy-text-policy');
const {scope:codexScope}=require('../plan/codex-text-policy');
const {catalog,invalidate}=require('./agy-catalog');
const {makeCatalog}=require('./codex-catalog');
const {installTextSelection}=require('../agents/integrations/antigravity/selected-text');
const {installCodexText}=require('../agents/integrations/codex/selected-text');
const {progressFor,limits}=require('../agents/integrations/antigravity/progress-deadline');

function expose(task,record,id) {
  const assignment=record?.resolvedPlan?.tasks?.find(t=>t.taskId===id)?.resolvedAssignment;
  if(!assignment?.agy && !assignment?.codex)return task;
  const meta=record.executionResult?.tasks?.find(t=>t.taskId===id)?.metadata;
  if(assignment.codex)return {...task,codex:{...assignment.codex,launched:meta?.codexLaunch??null}};
  const confirmed=meta?.effectiveModel?{model:meta.effectiveModel,thoughtLevel:meta.effectiveThoughtLevel}:null;
  return {...task,agy:{...assignment.agy,confirmed,deadline:meta?.deadline}};
}

async function readCatalog(load,refresh) {
  if(!load)return undefined;
  try{return await load(refresh);}
  catch(error){return {models:[],failure:/^[A-Z_]+$/.test(error.code)?error.code:/^[A-Z_]+$/.test(error.message)?error.message:'MODEL_CATALOG_UNAVAILABLE'};}
}
const fields={scope:'text-only owner/researcher',default:'auto',taskFields:['model','thoughtLevel'],cacheSeconds:60};

function addTextRouting(server) {
  const gateway=server?.gateway;
  if(!gateway?.planHost)return server;
  // A fresh public installation has no text grants. Don't launch CLI discovery
  // until the operator has enabled these workers.
  const enabled=id=>gateway.capabilityRegistry?.agents?.[id]?.capabilities?.reasoning?.status==='VERIFIED';
  if(enabled('antigravity'))installTextSelection(gateway);
  const codex=enabled('codex') && installCodexText(gateway);
  const codexCatalog=codex && makeCatalog(codex);
  const agyCatalog=gateway.planHost.dispatchPolicy?.automaticAgyText && catalog;
  if(!agyCatalog && !codexCatalog)return server;
  const store=gateway.planHost.runStore;
  const entry=gateway.runtimeRegistry.resolve('antigravity');
  return {
    gateway,
    listTools() {
      return server.listTools().map(tool=>{
        const schema=tool.inputSchema.properties;
        if(schema.plan)schema.plan.description+=' For Antigravity and Codex text-only owner/researcher tasks OMA picks the model and effort. Use tasks[].model (current ID) and/or tasks[].thoughtLevel only for explicit overrides. Validate to preview resolvedAssignments[].agy or .codex. Results include agy.confirmed or codex.launched. For slow AGY tasks use waitForCompletion=false and poll oma_get_run for agyProgress.';
        if(tool.name==='oma_get_run')tool.description+=' Active AGY text tasks expose agyProgress (elapsedMs, idleForMs, remainingMs, extendedByMs, hardMs) in the dispatching server.';
        if(tool.name==='oma_get_capabilities')schema.refreshModels={type:'boolean',description:'Refresh AGY and Codex model and reasoning level lists.'};
        return tool;
      });
    },
    async callTool(name,args={}) {
      const plan=args.plan;
      const preview=['oma_validate_plan','oma_run_plan'].includes(name) && Array.isArray(plan?.tasks)
        && !plan.projectTest && !plan.projectOperations;
      if(preview && ['model','thoughtLevel','thought_level','effort'].some(k=>Object.hasOwn(plan,k)))
        throw Error('Set model and thoughtLevel on the task, not the plan');
      const needed=agent=>preview && plan.tasks.some(t=>t && eligible(t) && (!t.preferredAgent||t.preferredAgent===agent));
      const [agyChoices,codexChoices]=await Promise.all([
        needed('antigravity') && agyCatalog?readCatalog(agyCatalog):undefined,
        needed('codex') && codexCatalog?readCatalog(codexCatalog):undefined
      ]);
      const choices=codexChoices && {...codexChoices,configuredModel:codex.env.OMA_CODEX_MODEL?.trim(),
        configuredEffort:codex.env.OMA_CODEX_REASONING_EFFORT?.trim()};
      const result=await scope.run(agyChoices,()=>codexScope.run(choices,()=>server.callTool(name,args)));
      if(name==='oma_get_capabilities'){
        const refresh=args.refreshModels===true;
        const [agy,cx]=await Promise.all([readCatalog(agyCatalog,refresh),readCatalog(codexCatalog,refresh)]);
        const timeout=entry?.defaults?.timeoutMs??gateway.planHost.executionBridge?.timeoutMs;
        return {...result,
          ...(agy && {agyTextRouting:{...agy,...fields,deadline:limits(timeout,entry?.defaults?.timeoutMs!=null || Boolean(process.env.OMA_EXECUTION_TIMEOUT_MS))}}),
          ...(cx && {codexTextRouting:{...cx,...fields}})};
      }
      if(name==='oma_get_task_result' && result)return expose(result,store.getRun(args.runId),args.taskId);
      if(['oma_run_plan','oma_get_run'].includes(name) && result?.runId && Array.isArray(result.tasks)){
        const record=store.getRun(result.runId);
        if(record?.executionResult?.tasks?.some(t=>['SESSION_CONFIG_NOT_SUPPORTED','SESSION_CONFIG_NOT_CONFIRMED','SESSION_CONFIG_DRIFT'].includes(t.error?.code)))invalidate();
        const progress=progressFor(result.runId);
        return {...result,...(progress.length && {agyProgress:progress}),tasks:result.tasks.map(t=>expose(t,record,t.taskId))};
      }
      return result;
    }
  };
}
// Compose once per registry snapshot, including replacements after an idle reload.
function withTextSelection(host) {
  if (!host?.current?.server || typeof host.refresh!=='function') return addTextRouting(host);
  const seen=new WeakSet();
  function prepare(){
    const snapshot=host.current;
    if(!seen.has(snapshot)){
      snapshot.server=addTextRouting(snapshot.server);
      seen.add(snapshot);
    }
  }
  prepare();
  return {
    listTools(){ prepare();return host.listTools(); },
    async callTool(name,args){
      if(['oma_get_capabilities','oma_validate_plan','oma_run_plan'].includes(name))host.refresh();
      prepare();
      return host.callTool(name,args);
    }
  };
}
module.exports={addTextRouting,withTextSelection};
