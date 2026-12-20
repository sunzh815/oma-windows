"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");
const { isDeepStrictEqual } = require("node:util");
const { FileRunStore } = require("../../../plan/file-run-store");
const { relativePath } = require("./scoped-file-broker");
const { HOST_BRIDGE_DISPATCH } = require("../../capability/bridge-dispatch");
const { readRuntimeRebind } = require("./acp-runtime-rebind");

const root = path.resolve(__dirname,"../../../..");
const diagnostics = path.join(root,"work/diagnostics/agy-acp-read-route");
const PROFILE = "scoped_workspace_read";
const identifier = /^run-[A-Za-z0-9_-]+$/;
const acceptanceChecks = ["defaultClosed","correctSurface","fixedOwner","singleExecution","toolReceipts",
  "knownOutput","sourceUnchanged","cleanLifecycle","revoked","registryUnchanged"];
const hostFiles = [
  "src/agents/integrations/index.js","src/plan/file-run-store.js","scripts/oma-mcp-stdio.js",
  "src/execution/oma-execution-bridge.js","src/mcp/runtime-availability-guard.js",
  ...["host-integration","acp-read-host-route","acp-read-host-grant","acp-scoped-read-delivery",
    "acp-read-release-proof","acp-text-config-compatibility","read-production","text-route"].map(name => "src/agents/integrations/antigravity/"+name+".js")
];
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const fail = code => { throw Object.assign(new Error(code),{code}); };

function plainPath(value) {
  const target=path.resolve(value);
  for(let cursor=target;;cursor=path.dirname(cursor)) {
    if(fs.existsSync(cursor) && fs.lstatSync(cursor).isSymbolicLink()) fail("ACP_READ_HOST_PATH_REDIRECTED");
    if(cursor===path.dirname(cursor))break;
  }
  return target;
}
function safeFile(file, limit = 65536) {
  plainPath(file);
  const info=fs.lstatSync(file);
  if(!info.isFile() || info.nlink!==1 || info.size>limit || fs.realpathSync(file)!==file) fail("ACP_READ_HOST_FILE_INVALID");
  return fs.readFileSync(file);
}
function scopePaths(options = {}) {
  if(Object.keys(options).some(k=>k!=="stageRoot"))fail("ACP_READ_HOST_OPTIONS_INVALID");
  if(!options.stageRoot) return {
    activation:path.join(root,"work/approvals/agy-acp-scoped-read-route.json"),
    requests:path.join(root,"work/runtime/acp-scoped-read-grants"),
    workspaceRoot:path.join(root,"work/agent-workspaces/antigravity"),
    runStoreDir:process.env.OMA_RUN_STORE_DIR || path.join(root,"work/run-store"),
    isolated:false
  };
  const stage=plainPath(options.stageRoot);
  if(stage!==options.stageRoot || path.dirname(stage)!==diagnostics || !identifier.test(path.basename(stage)) ||
      fs.realpathSync(stage)!==stage || !fs.statSync(stage).isDirectory())fail("ACP_READ_DIAGNOSTIC_ROOT_INVALID");
  return {activation:path.join(stage,"scoped-read-activation.json"), requests:path.join(stage,"requests"),
    workspaceRoot:path.join(stage,"workspaces"),runStoreDir:path.join(stage,"run-store"),isolated:true};
}
function integrationBinding() {
  return Object.fromEntries(hostFiles.map(name=>[name,digest(safeFile(path.join(root,name),1048576))]));
}
const loadedBinding = integrationBinding();
function prepareReadActivation(approvedRuntimeBinding) {
  const proof=require("./acp-read-release-proof").verifyReadReleaseProof(approvedRuntimeBinding);
  // Release proof already measures the live executable and its pinned configuration.
  const current=integrationBinding();
  if(!isDeepStrictEqual(current,loadedBinding))fail("ACP_READ_HOST_RESTART_REQUIRED");
  if(!/^[a-f0-9]{64}$/.test(proof.proofSha256) || !/^[a-f0-9]{64}$/.test(proof.binding))fail("ACP_READ_RUNTIME_UNBOUND");
  return {transport:"acp",profile:PROFILE,capabilities:["filesystem_read"],
    evidenceId:proof.evidenceId,proofSha256:proof.proofSha256,binding:proof.binding,
    runtimeVersion:proof.runtimeVersion,runtimeFingerprint:proof.runtimeFingerprint,
    integrationBinding:{...current,qualifiedRuntimeAndTools:proof.binding}};
}
function getActivation(paths, getCurrent) {
  try {
    const approvalBytes=safeFile(paths.activation);
    const {approval,...entry}=JSON.parse(approvalBytes);
    const rebind=!paths.isolated && readRuntimeRebind()?.filesystemRead;
    const carried=rebind?.approvalSha256===digest(approvalBytes) ? rebind.activation : undefined;
    const current=getCurrent(carried?.binding);
    if(!isDeepStrictEqual(current,carried || entry))return null;
    if(carried && (entry.transport!==current.transport || entry.profile!==current.profile ||
        entry.evidenceId!==current.evidenceId || entry.proofSha256!==current.proofSha256 ||
        !isDeepStrictEqual(entry.capabilities,current.capabilities)))return null;
    if(paths.isolated) {
      if(!isDeepStrictEqual(approval,{kind:"ISOLATED_HOST_INTEGRATION"}))return null;
    } else {
      if(approval?.kind!=="EXPLICIT_PRODUCTION_APPROVAL" || typeof approval.receipt!=="string" || !approval.receipt.trim() ||
          !identifier.test(approval.integrationId) || !/^[a-f0-9]{64}$/.test(approval.integrationSha256))return null;
      const bytes=safeFile(path.join(diagnostics,approval.integrationId,"acceptance.json"));
      if(digest(bytes)!==approval.integrationSha256)return null;
      const accepted=JSON.parse(bytes);
      if(accepted.status!=="PASS" || accepted.evidenceId!==entry.evidenceId || accepted.proofSha256!==entry.proofSha256 ||
          accepted.binding!==entry.binding || !isDeepStrictEqual(accepted.integrationBinding,entry.integrationBinding) ||
          !isDeepStrictEqual(accepted.checks,Object.fromEntries(acceptanceChecks.map(name=>[name,true]))))return null;
    }
    return current;
  } catch { return null; }
}

function checkWorkspace(workspace, configured) {
  if(typeof workspace!=="string" || !path.isAbsolute(workspace) || plainPath(workspace)!==workspace ||
      fs.realpathSync(workspace)!==workspace || !fs.statSync(workspace).isDirectory())fail("ACP_READ_SOURCE_INVALID");
  const rel=path.relative(configured,workspace);
  if(!rel || rel===".." || rel.startsWith(".."+path.sep) || path.isAbsolute(rel))fail("ACP_READ_SOURCE_OUT_OF_SCOPE");
}
function namedSources(readFiles) {
  if(!Array.isArray(readFiles) || !readFiles.length || readFiles.length>128 ||
      readFiles.some(file=>relativePath(file)!==file) || new Set(readFiles.map(f=>f.toLowerCase())).size!==readFiles.length)
    fail("ACP_READ_SOURCE_MANIFEST_INVALID");
  return readFiles;
}
// Trusted Host API: only these staged files can ever be selected by the plan.
// A random single-use plan is bound to the assigned owner, task and exact goal.
function issueReadTask({workspace,readFiles,taskId,goal},options) {
  const paths=scopePaths(options);
  checkWorkspace(workspace,paths.workspaceRoot);namedSources(readFiles);
  if(typeof goal!=="string" || !goal.trim() || Buffer.byteLength(goal)>32768 ||
      typeof taskId!=="string" || !/^[A-Za-z0-9_-]{1,120}$/.test(taskId))fail("ACP_READ_TASK_INVALID");
  plainPath(paths.requests);fs.mkdirSync(paths.requests,{recursive:true});
  const planId="acp-read-"+randomUUID();
  const manifest={planId,taskId,goalSha256:digest(goal),workspace,readFiles};
  fs.writeFileSync(path.join(paths.requests,planId+".json"),JSON.stringify(manifest),{flag:"wx",flush:true});
  return {planId,goal,tasks:[{taskId,goal,role:"owner",preferredAgent:"antigravity",executionProfile:PROFILE,
    requires:["filesystem_read"],dependsOn:[]}]};
}
function createReadHost(options) {
  const paths=scopePaths(options), store=new FileRunStore({dir:paths.runStoreDir});
  let lastVerified, lastRuntimeBinding, validUntil=0;
  function current(runtimeBinding) {
    if(runtimeBinding!==lastRuntimeBinding || Date.now()>=validUntil) {
      lastVerified=prepareReadActivation(runtimeBinding);
      lastRuntimeBinding=runtimeBinding;
      validUntil=Date.now()+1000;
    }
    return lastVerified;
  }
  return {workspaceRoots:[paths.workspaceRoot], getApprovedRoute:()=>getActivation(paths,current),
    authorizeTask(task,context) {
      const planId=task.metadata?.planId;
      if(!context[HOST_BRIDGE_DISPATCH] || context.agentId!=="antigravity" || !/^acp-read-[0-9a-f-]{36}$/.test(planId) ||
          task.metadata?.originalTaskId!==context.taskId || task.metadata?.role!=="owner") fail("ACP_READ_HOST_TASK_REQUIRED");
      const manifest=JSON.parse(safeFile(path.join(paths.requests,planId+".json")));
      const run=store.getRun(context.runId),plan=run?.resolvedPlan,row=plan?.tasks?.find(t=>t.taskId===context.taskId);
      if(run?.status!=="RUNNING" || run.runId!==context.runId || plan?.planId!==planId ||
          row?.resolvedAssignment?.resolvedOwner!=="antigravity" || row.role!=="owner" || row.executionProfile!==PROFILE ||
          manifest.planId!==planId || manifest.taskId!==context.taskId || digest(row.goal)!==manifest.goalSha256) fail("ACP_READ_HOST_TASK_MISMATCH");
      checkWorkspace(manifest.workspace,paths.workspaceRoot); namedSources(manifest.readFiles);
      const claim=path.join(paths.requests,planId+".claimed");
      try {fs.writeFileSync(claim,JSON.stringify({runId:context.runId,taskId:context.taskId}),{flag:"wx",flush:true});}
      catch(e){if(e.code==="EEXIST")fail("ACP_READ_TASK_ALREADY_CONSUMED");throw e;}
      return {runId:context.runId,ownerTaskId:context.taskId,workspace:manifest.workspace,readFiles:manifest.readFiles};
    }};
}
module.exports={createReadHost,prepareReadActivation,issueReadTask};
