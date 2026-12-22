'use strict';
const {scope,eligible}=require('../plan/agy-text-policy');
const {scope:codexScope}=require('../plan/codex-text-policy');
const {catalog,invalidate}=require('./agy-catalog');
const {makeCatalog}=require('./codex-catalog');
const {installTextSelection}=require('../agents/integrations/antigravity/selected-text');
const {installCodexText}=require('../agents/integrations/codex/selected-text');
const {progressFor,limits}=require('../agents/integrations/antigravity/progress-deadline');

const {createMemory,tool:memoryTool}=require('./project-memory');
const {compile}=require('../plan/team-plan');
const {resources,profile,reserve}=require('../plan/resources');
const {makeUsage}=require('./resource-usage');
const {assertCoordinator,assertTopLevel}=require('../gateway/external-coordinator-gateway');
const {installDelivery,interrupted}=require('../execution/verified-delivery');
const {defaults,caps}=require('../plan/delivery-policy');
const {history,snapshot,MIN_SAMPLES}=require('../plan/routing-history');

function expose(task,record,id) {
  const outcome=record?.executionResult?.tasks?.find(t=>t.taskId===id);
  if(outcome?.reusedFrom)task={...task,reusedFrom:outcome.reusedFrom};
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
  const enabled=id=>require('../agents/integrations/antigravity/acp-adapter').BASE.every(
    k=>gateway.capabilityRegistry?.agents?.[id]?.capabilities?.[k]?.status==='VERIFIED');
  if(enabled('antigravity'))installTextSelection(gateway);
  const codex=enabled('codex')&&installCodexText(gateway);
  const codexCatalog=codex && makeCatalog(codex);
  const agyCatalog=enabled('antigravity')&&gateway.planHost.dispatchPolicy?.automaticAgyText && catalog;
  // Re-check the admitted transport before generating drafts. An inventory-only
  // session can list models even when the actual worker has not been approved.
  const agyReady=async()=>{
    if(!agyCatalog)return false;
    try {
      const h=await gateway.runtimeRegistry.resolve('antigravity').adapter.healthCheck();
      return h.transportHealth?.acp?.available===true;
    }catch{return false;}
  };
  const {createService,rootFor,tool:workflowTool,describe}=require('../autonomy/service');
  const {observe}=require('../autonomy/budget');
  const loadUsage=makeUsage(codex,Boolean(agyCatalog),gateway.runtimeRegistry);
  const usage=async options=>{
    const data=await loadUsage(options);
    try{return observe(data,root);}catch{return data;}
  };
  const active=installDelivery(gateway.planHost);
  if(!agyCatalog && !codexCatalog && !gateway.planHost.dispatchPolicy?.verifiedDelivery)return server;
  const store=gateway.planHost.runStore;
  const root=rootFor(store);
  const memory=createMemory({store});
  const entry=gateway.runtimeRegistry.resolve('antigravity');
  const service=createService({client:server.clientContext.client,root,memory,call:(n,a)=>api.callTool(n,a)});
  const api={
    gateway,
    recoverWorkflows:service.recover,
    listTools() {
      return server.listTools().map(tool=>{
        const schema=tool.inputSchema.properties;
        if(schema.plan)schema.plan.description+=' For Antigravity and Codex text-only owner/researcher tasks OMA picks the model and effort. Use tasks[].model (current ID) and/or tasks[].thoughtLevel only for explicit overrides. Validate to preview resolvedAssignments[].agy or .codex. Results include agy.confirmed or codex.launched. For slow AGY tasks use waitForCompletion=false and poll oma_get_run for agyProgress.';
        if(schema.plan && gateway.planHost.dispatchPolicy.verifiedDelivery)schema.plan.description+=' To require independent acceptance and bounded repairs on text tasks, add plan.delivery={maxRepairs:1,maxParallel:2,timeoutMs:300000}. Each text owner requires a different reviewer with executionProfile reviewer_safe, requires [review,tool_free_review], reviewsTaskId and dependsOn only that owner. Researcher tasks must feed a deliverable. Omit preferredAgent for load/history selection. To resume a failed or cancelled delivery, include delivery.resumeFrom with its runId. Check delivery.units and delivery.attempts via oma_get_run.';
        if(schema.plan)schema.plan.description+=' Use plan.competition={criteria:["..."]} instead of tasks for two independent Codex drafts and a blind Gemini judge. Optional candidates and judge use {preferredAgent,model?,thoughtLevel?}; judge agent must differ from all candidates. Use plan.discussion={rounds:1} instead of tasks for bounded Codex to Gemini Q&A and a final synthesis. For a panel set discussion.experts to 1-3 members, using distinct models if sharing an agent. Both need planId and goal. Prefer Codex and Gemini. DeepSeek is a reserve.';
        if(tool.name==='oma_get_capabilities')schema.refreshUsage={type:'boolean',description:'Refresh local CLI quota windows now.'};
        if(tool.name==='oma_get_run')tool.description+=' Active AGY text tasks expose agyProgress (elapsedMs, idleForMs, remainingMs, extendedByMs, hardMs) in the dispatching server.';
        if(tool.name==='oma_get_capabilities')schema.refreshModels={type:'boolean',description:'Refresh AGY and Codex model and reasoning level lists.'};
        if(schema.plan)schema.plan.description+=' Use memory={project:"oma",ids:[...]} for selected notes, or {project:"oma",auto:true} for relevance search. Preview via oma_project_memory first.';
        return tool;
      }).concat(structuredClone(memoryTool),structuredClone(workflowTool));
    },
    async callTool(name,args={}) {
      if(name==='oma_workflow'){
        assertCoordinator(gateway.caller(server.clientContext));assertTopLevel(server.clientContext);
        return service.call(args);
      }
      if(name==='oma_project_memory'){
        assertCoordinator(gateway.caller(server.clientContext));assertTopLevel(server.clientContext);
        return memory.call(args);
      }
      const submit=['oma_validate_plan','oma_run_plan'].includes(name);
      if(submit||name==='oma_get_capabilities'){
        assertCoordinator(gateway.caller(server.clientContext));
        if(submit)assertTopLevel(server.clientContext);
      }
      let plan=args.plan;
      if(submit){
        try{
          const selection=plan?.memory;
          plan=compile(selection===undefined?plan:structuredClone(plan));
          memory.attach(plan,selection);
        }catch(error){
          const validation={valid:false,errors:[{code:error.code||'INVALID_TEAM_PLAN',message:error.message}],resolvedAssignments:[]};
          return name==='oma_validate_plan'?validation:{status:'PLAN_VALIDATION_FAILED',validation};
        }
        args={...args,plan};
      }
      if(plan && Object.hasOwn(plan,'delivery') && (Object.hasOwn(plan,'projectOperations')||Object.hasOwn(plan,'projectTest')))
        throw Error('Delivery requires a text plan');
      const preview=['oma_validate_plan','oma_run_plan'].includes(name) && Array.isArray(plan?.tasks)
        && !plan.projectTest && !plan.projectOperations;
      if(preview && ['model','thoughtLevel','thought_level','effort'].some(k=>Object.hasOwn(plan,k)))
        throw Error('Set model and thoughtLevel on the task, not the plan');
      const needed=agent=>preview && plan.tasks.some(t=>t && eligible(t) && (!t.preferredAgent||t.preferredAgent===agent));
      const review=preview&&plan.tasks.some(t=>t?.executionProfile==='reviewer_safe'&&!t.preferredAgent);
      const probeAgy=review||needed('antigravity');
      const ready=probeAgy&&agyCatalog?await agyReady():false;
      const budgets=preview?await usage({needCodex:review||needed('codex'),needAgy:ready}):null;
      const [agyChoices,codexChoices]=await Promise.all([
        needed('antigravity') && agyCatalog?(ready?readCatalog(agyCatalog):{failure:'AGY_TEXT_ROUTE_UNAVAILABLE',models:[]}):undefined,
        needed('codex') && codexCatalog?readCatalog(codexCatalog):undefined
      ]);
      const choices=codexChoices && {...codexChoices,configuredModel:codex.env.OMA_CODEX_MODEL?.trim(),
        configuredEffort:codex.env.OMA_CODEX_REASONING_EFFORT?.trim()};
      const result=await resources.run(budgets,()=>history.run(preview?snapshot(store):null,()=>
        scope.run(agyChoices,()=>codexScope.run(choices,()=>server.callTool(name,args)))));
      if(name==='oma_get_capabilities'){
        const refresh=args.refreshModels===true;
        const profiles=require('../engineering/profiles');
        if(root===require('node:path').resolve(__dirname,'../../work/run-store/workflows')&&process.env.OMA_OFFLINE!=='1')
          profiles.refresh(false).catch(()=>{});
        const ready=result.agents?.find(a=>a.agentId==='antigravity')?.textRoute?.available===true;
        const resourceUsage=await usage({refresh:args.refreshUsage===true,needAgy:ready});
        const [agy,cx]=await Promise.all([ready?readCatalog(agyCatalog,refresh):agyCatalog?{models:[],failure:'AGY_TEXT_ROUTE_UNAVAILABLE'}:undefined,readCatalog(codexCatalog,refresh)]);
        const timeout=entry?.defaults?.timeoutMs??gateway.planHost.executionBridge?.timeoutMs;
        const models=[...(agy?.models||[]),...(cx?.models||[])];
        let inventory;
        try{inventory=profiles.inventory(root,{codex:cx,antigravity:agy});}catch{inventory={status:'unavailable'};}
        return {...result,resourceUsage,modelInventory:inventory,profileSources:profiles.status(),modelProfiles:models.map(m=>({
            id:m.id,...profile(m.id),levels:m.levels,published:profiles.profile(m.id)})),
          workflows:describe(root),projectMemory:{projects:['oma'],selection:'explicit-or-auto',tool:'oma_project_memory'},teamModes:{competition:{candidates:[2,3],blind:true},discussion:{rounds:[1,2],experts:[1,2,3]},quotaCacheSeconds:60,reservePercent:reserve,preferred:['codex','gemini'],backup:'deepseek_harness'},
          ...(gateway.planHost.dispatchPolicy?.verifiedDelivery && {verifiedDelivery:{defaults,caps,scope:'reviewer_safe approvals required, text only',historyMinSamples:MIN_SAMPLES}}),
          ...(agy && {agyTextRouting:{...agy,...fields,deadline:limits(timeout,entry?.defaults?.timeoutMs!=null || Boolean(process.env.OMA_EXECUTION_TIMEOUT_MS?.trim()))}}),
          ...(cx && {codexTextRouting:{...cx,...fields}})};
      }
      if(name==='oma_get_task_result' && result)return expose(result,store.getRun(args.runId),args.taskId);
      if(['oma_run_plan','oma_get_run'].includes(name) && result?.runId && Array.isArray(result.tasks)){
        const record=store.getRun(result.runId);
        if(record?.executionResult?.tasks?.some(t=>['SESSION_CONFIG_NOT_SUPPORTED','SESSION_CONFIG_NOT_CONFIRMED','SESSION_CONFIG_DRIFT'].includes(t.error?.code)))invalidate();
        const progress=progressFor(result.runId);
        const delivery=active.get(result.runId)?.snapshot()||record?.executionResult?.delivery||record?.deliveryCheckpoint?.view;
        if(delivery && interrupted(record))result.status='INTERRUPTED';
        return {...result,...(delivery&&{delivery}),...(progress.length && {agyProgress:progress}),tasks:result.tasks.map(t=>expose(t,record,t.taskId))};
      }
      return result;
    }
  };
  return api;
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
  if(require.main?.filename===require.resolve('../../scripts/oma-mcp-stdio')){
    try{host.current.server.recoverWorkflows?.();}catch(e){process.stderr.write('Workflow recovery skipped '+(e.code||'UNAVAILABLE')+'\n');}
  }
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
