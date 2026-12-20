"use strict";

const fs = require("node:fs");
const path = require("node:path");
const {createHash} = require("node:crypto");
const {isDeepStrictEqual} = require("node:util");
const {OmaExecutionBridge} = require("./oma-execution-bridge");
const {RuntimeAvailabilityGuard} = require("../mcp/runtime-availability-guard");
const {HOST_BRIDGE_DISPATCH} = require("../agents/capability/bridge-dispatch");
const {analysisContractScopeAllowed,normalizeAnalysisContract,matchesAnalysisScope} = require("./analysis-contract");

// One pending, single-use delivery for the exact task admitted by this Host.
// The approved broker still verifies named files on opened handles.
const receivers = new WeakMap();
const deliverySources = ["src/execution/host-analysis-dispatch.js","src/execution/analysis-contract.js",
  "src/agents/integrations/codex/index.js","src/agents/integrations/codex/repo-analysis.js","src/agents/integrations/codex/adapter.js",
  "src/agents/integrations/antigravity/scoped-file-broker.js","src/agents/registry/runtime-contract-grants.js","src/plan/plan-submission-host.js",
  "src/execution/oma-execution-bridge.js","src/agents/registry/capability-registry.js","src/mcp/runtime-availability-guard.js","scripts/oma-mcp-stdio.js"];
function deliveryFingerprint() {
  const root=path.resolve(__dirname,"../..");
  return Object.fromEntries(deliverySources.map(f=>[f,createHash("sha256").update(fs.readFileSync(path.join(root,f))).digest("hex")]));
}
const loadedFingerprint=deliveryFingerprint();
function acceptsAnalysisGrant(grant) {
  return grant?.status==="VERIFIED" && matchesAnalysisScope(grant.scope) &&
    typeof grant.approvalAuthority?.receipt==="string" && grant.approvalAuthority.receipt.trim().length>0 &&
    /^[a-f0-9]{64}$/.test(grant.approvalAuthority.receiptSha256||"") && /^[a-f0-9]{64}$/.test(grant.baseRecordSha256||"") && grant.binding?.platform===process.platform &&
    grant.binding?.runtimeVersion && grant.binding?.runtimeFingerprint && grant.binding?.commandTool &&
    Array.isArray(grant.evidence) && grant.evidence.length>0 && isDeepStrictEqual(grant.hostDeliveryBinding,loadedFingerprint);
}
const keyFor = (runId,taskId)=>JSON.stringify([runId,taskId]);
const failure = code=>Object.assign(new Error(code),{code});
const sort = xs=>[...xs].sort();
const sameCaps=(a,b)=>Array.isArray(a) && Array.isArray(b) && JSON.stringify(sort(a))===JSON.stringify(sort(b));

function installAnalysisReceiver(adapter) {
  if (!adapter?.supportsAnalysisContract || receivers.has(adapter)) return;
  const pending = new Map(), run = adapter.runTask.bind(adapter);
  receivers.set(adapter,pending);
  adapter.runTask = (task,context={})=>{
    const ticket=pending.get(keyFor(context.runId,context.taskId));
    if (!ticket) return run(task,context);
    if (!context[HOST_BRIDGE_DISPATCH] || ticket.consumed || task.metadata?.analysisContract ||
        context.agentId!==ticket.owner || task.metadata?.role!==ticket.role || task.metadata?.originalTaskId!==context.taskId ||
        task.metadata?.planId!==ticket.planId || !sameCaps(ticket.requires,context.requirements)) {
      return {status:"ERROR",error:{code:"ANALYSIS_DELIVERY_MISMATCH",message:"The admitted task and Worker request differ"}};
    }
    ticket.consumed=true;
    return run({...task,cwd:ticket.cwd,timeoutMs:ticket.timeoutMs,metadata:{...task.metadata,analysisContract:ticket.contract}},
      {...context,cwd:ticket.cwd,timeoutMs:ticket.timeoutMs});
  };
}

function validateSource(bridge,owner,contract) {
  const parent=path.resolve(bridge.workerWorkspaceRoot,owner);
  const source=path.resolve(bridge.cwd,contract.workspace);
  const relative=path.relative(parent,source);
  if(path.dirname(parent)!==path.resolve(bridge.workerWorkspaceRoot) || !relative || relative===".." ||
     relative.startsWith(".."+path.sep) || path.isAbsolute(relative) || relative.split(path.sep).some(x=>x.startsWith(".oma-")) ||
     fs.realpathSync(parent)!==parent || fs.realpathSync(source)!==source || !fs.statSync(source).isDirectory()) {
    throw failure("WORKSPACE_OUT_OF_SCOPE");
  }
  return source;
}

function hostWithAnalysisDispatch(bridge) {
  if (!(bridge instanceof OmaExecutionBridge) || bridge.supportsAnalysisPreparation || !bridge.workerWorkspaceRoot ||
      bridge.capabilityGate || process.platform!=="win32") return bridge;
  const pool=bridge.runtimeRegistry, targets=new Map();
  for(const entry of pool.entries?.values() || []) {
    const outer=entry.adapter, inner=outer instanceof RuntimeAvailabilityGuard?outer.adapter:outer;
    if(!receivers.has(inner))continue;
    if(outer!==inner && !("supportsAnalysisContract" in outer))
      Object.defineProperty(outer,"supportsAnalysisContract",{get:()=>inner.supportsAnalysisContract===true});
    targets.set(entry.agentId,receivers.get(inner));
  }
  if(!targets.size)return bridge;
  async function execute(plan,options={}) {
    if(!plan?.tasks?.some(t=>t.analysisContract)) return bridge.execute(plan,options);
    // Only an actual resolved plan from the admission host is accepted here.
    if(!options.dispatchPolicy || plan.tasks.some(t=>t.omaTask))throw failure("ANALYSIS_ADMISSION_REQUIRED");
    const prepared=bridge.prepare(plan,options);
    const bound=[];
    try {
      for(const task of plan.tasks.filter(t=>t.analysisContract)) {
        const row=prepared.tasks.find(t=>t.taskId===task.taskId), owner=task.resolvedAssignment?.resolvedOwner;
        const record=options.dispatchPolicy.registry?.agents[owner]?.capabilities.repo_analysis;
        const target=targets.get(owner);
        if(!target || !owner || row?.agentId!==owner || !analysisContractScopeAllowed(task) || record?.status!=="VERIFIED" ||
           !matchesAnalysisScope(record.scope))throw failure("ANALYSIS_ADMISSION_REQUIRED");
        const contract=normalizeAnalysisContract(task.analysisContract), id=keyFor(prepared.runId,task.taskId);
        if(target.has(id))throw failure("DUPLICATE_ANALYSIS_DISPATCH");
        const configured=process.env.OMA_EXECUTION_TIMEOUT_MS?.trim()?bridge.timeoutMs:90000;
        const timeoutMs=Math.min(90000,configured,pool.resolve(owner)?.defaults?.timeoutMs??90000);
        if(!Number.isInteger(timeoutMs)||timeoutMs<1000)throw failure("INVALID_ANALYSIS_TIMEOUT");
        // The immutable prepared container contains independently mutable task
        // records; carry the actual contract into the existing preflight.
        row.analysisContract=contract;
        const ticket={owner,role:task.role,requires:[...task.requires],planId:plan.planId,contract,
          cwd:validateSource(bridge,owner,contract),timeoutMs,consumed:false};
        target.set(id,ticket);
        bound.push([target,id]);
      }
      return await bridge.execute(prepared,options);
    } finally {
      for(const [target,id] of bound) target.delete(id);
    }
  }
  return new Proxy(bridge,{get(target,key) {
    if(key==="supportsAnalysisPreparation")return true;
    if(key==="acceptsAnalysisGrant")return acceptsAnalysisGrant;
    if(key==="execute")return execute;
    const value=Reflect.get(target,key,target);
    return typeof value==="function"?value.bind(target):value;
  }});
}

module.exports={hostWithAnalysisDispatch,installAnalysisReceiver,deliveryFingerprint};
