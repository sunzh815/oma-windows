"use strict";

const path=require("node:path");
const {HOST_BRIDGE_DISPATCH}=require("../../capability/bridge-dispatch");
const {installAnalysisReceiver}=require("../../../execution/host-analysis-dispatch");
const {ANALYSIS_SCOPE}=require("../../../execution/analysis-contract");
const {scope:sessionScope}=require("../../../execution/session-contract");
const {createAcpFileTaskAdapter}=require("./acp-production-file-task");
const {createAcpRepoTaskAdapter}=require("./acp-production-repo-task");
const {createAcpSessionDelivery}=require("./acp-session-delivery");
const {releaseReader,features,root}=require("./acp-worker-release");
const installations=new WeakMap();
const { FileRunStore }=require("../../../plan/file-run-store");
const scopes={
  filesystem_read:{contract:"hostReadManifest",profile:"scoped_workspace_read",tools:"none",maxPromptBytes:65536},
  filesystem_write:{profile:"coding_safe",filesystem:"host-manifest-ntfs-transaction",operations:["create","modify"],command:"none"},
  coding:{profile:"coding_safe",filesystem:"host-manifest-ntfs-transaction",language:"text",command:"none"},
  repo_analysis:ANALYSIS_SCOPE,
  persistent_session:sessionScope
};
function withAcpWorkerFeatures(base,options) {
  const stage=options.workerFeatureStage, readRelease=releaseReader(stage);
  const runStoreDir=stage?path.join(stage,"run-store"):path.resolve(process.env.OMA_RUN_STORE_DIR || path.join(root,"work/run-store"));
  const workerRoot=path.join(root,"work/agent-workspaces/antigravity");
  const store=new FileRunStore({dir:runStoreDir});
  const reader=require("./desktop-delivery").createDesktopRead(base,readRelease);
  const file=createAcpFileTaskAdapter({runText:base.runTask.bind(base),projectRoot:root,workerRoot,getRun:id=>store.getRun(id),isApproved:requirements=>
    requirements.filter(r=>features.includes(r)).every(r=>readRelease()?.capabilities.includes(r))});
  const repo=createAcpRepoTaskAdapter({projectRoot:root,workerRoot,runText:base.runTask.bind(base)});
  const session=createAcpSessionDelivery({runStoreDir,getApprovedRoute:readRelease,
    ...(stage?{stateRoot:path.join(stage,"sessions")}:{})});
  const active=new Map(), wrapped=Object.create(base);
  function selected(task,context={}) {
    const caps=context.requirements??[];
    if(task.executionProfile==="scoped_workspace_read")return reader;
    if(task.executionProfile==="reviewer_safe" || !caps.some(c=>features.includes(c)))return null;
    if(caps.includes("persistent_session"))return session;
    if(caps.includes("repo_analysis"))return repo;
    return file;
  }
  const deny=code=>({status:"ERROR",error:{code,message:code},metadata:{transport:"acp",attemptsCount:0}});
  wrapped.transportForTask=(t,c)=>selected(t,c)?"acp":base.transportForTask(t,c);
  wrapped.supportsSessionContract=true;
  wrapped.supportsAnalysisContract=true;
  wrapped.healthCheck=async options=>{
    const h=await base.healthCheck(options);
    if(!h.transportHealth?.acp?.available)return {...h,dispatchableCapabilities:(h.dispatchableCapabilities||[]).filter(n=>!features.includes(n))};
    const caps=readRelease()?.capabilities??[];
    const allowed=(h.dispatchableCapabilities||[]).filter(c=>!features.includes(c));
    const profiles=[...(h.dispatchableProfiles||[])];
    if(caps.includes("filesystem_read"))profiles.push("scoped_workspace_read");
    if(caps.includes("persistent_session"))profiles.push("persistent_session_tool_free");
    if(caps.includes("repo_analysis"))profiles.push("scoped_repo_analysis");
    if(caps.includes("coding") && caps.includes("filesystem_write"))profiles.push("coding_safe");
    return {...h,dispatchableCapabilities:[...new Set([...allowed,...caps])],dispatchableProfiles:[...new Set(profiles)]};
  };
  wrapped.cancel=id=>active.has(id)?active.get(id).cancel(id):base.cancel(id);
  wrapped.runTask=async(t,c={})=>{
    const target=selected(t,c);
    if(!target)return base.runTask(t,c);
    const release=readRelease(),wanted=c.requirements.filter(x=>features.includes(x));
    if(!c[HOST_BRIDGE_DISPATCH] || c.agentId!=="antigravity" || !release ||
        wanted.some(x=>!release.capabilities.includes(x)))return deny("ACP_WORKER_FEATURE_NOT_APPROVED");
    const record=store.getRun(c.runId);
    const planned=record?.resolvedPlan?.tasks?.find(row=>row.taskId===c.taskId);
    if(record?.status!=="RUNNING" || record.resolvedPlan.planId!==t.metadata?.planId ||
        !planned || planned.resolvedAssignment?.resolvedAgent!=="antigravity" ||
        t.metadata?.originalTaskId!==c.taskId)return deny("ACP_HOST_ASSIGNMENT_MISMATCH");
    if(base.textTransport!=="acp" || !(await base.healthCheck()).transportHealth?.acp?.available)return deny("ACP_WORKER_ROUTE_UNAVAILABLE");
    if(active.size)return deny("ACP_WORKER_BUSY");
    active.set(t.taskId,target);
    try {return await target.runTask(t,c);} finally {active.delete(t.taskId);}
  };
  installations.set(wrapped,{readRelease,stage,runStoreDir});
  installAnalysisReceiver(wrapped);
  return wrapped;
}

// Only the trusted Host installation can present an operational grant. The
// historical raw Registry remains authoritative for clients without this adapter.
function runtimeWorkerRegistry(registry,runtimes,store) {
  const outer=runtimes?.resolve("antigravity")?.adapter;
  const installation=installations.get(outer?.adapter) || installations.get(outer);
  if(!installation || store?.dir!==installation.runStoreDir)return registry;
  if(!("supportsSessionContract" in outer)) Object.defineProperty(outer,"supportsSessionContract",{get:()=>true});
  const release=installation.readRelease();
  const agent=registry.agents.antigravity,caps={...agent.capabilities};
  for(const name of features) {
    if(!release?.capabilities.includes(name)) continue;
    caps[name]={status:"VERIFIED",verifiedVersion:require("./acp-client").VERSION,scope:scopes[name],evidenceId:release.evidenceId,
      evidence:[release.evidenceId],notes:[release.qualificationOnly?"Isolated Host acceptance":"Approved bounded ACP production release"]};
  }
  return {...registry,agents:{...registry.agents,antigravity:{...agent,capabilities:caps}}};
}
module.exports={withAcpWorkerFeatures,runtimeWorkerRegistry};
