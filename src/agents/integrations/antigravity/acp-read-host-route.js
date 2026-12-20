"use strict";

const { CAPABILITY_CATALOG } = require("../../capability/catalog");
const { HOST_BRIDGE_DISPATCH } = require("../../capability/bridge-dispatch");

const PROFILE = "scoped_workspace_read";
const readRequirements = new Set(["transport","structured_response","filesystem_read","timeout","cancel","process_cleanup","oma_task_execution"]);
const failure = code => ({status:"ERROR",error:{code,message:code},metadata:{transport:"acp",attemptsCount:0}});
function isReadRequest(task, context) {
  return task.executionProfile === PROFILE || (!task.executionProfile && context.requirements?.includes("filesystem_read"));
}
function allowedTask(task, context) {
  const meta = task.metadata || {};
  return context[HOST_BRIDGE_DISPATCH] === true && context.agentId === "antigravity" &&
    task.executionProfile === PROFILE && ["owner","researcher"].includes(meta.role) &&
    !meta.workerContract && !meta.testContract && !meta.analysisContract && !meta.sessionContract &&
    !meta.reviewPackage && !meta.nestedOmaRun && Array.isArray(context.requirements) &&
    context.requirements.includes("filesystem_read") && context.requirements.every(name => readRequirements.has(name));
}

// Compose at the production catalogue. The historical text/review integration
// remains available to its bound evidence and independent qualification tools.
function withScopedReadRoute(base, config, dependencies) {
  const makeHost = dependencies?.createHost || ((options) => require("./acp-read-host-grant").createReadHost(options));
  const makeReader = dependencies?.createReader || ((host) => require("./acp-scoped-read-delivery").createAcpScopedReadAdapter(host));
  const host = makeHost(config);
  let reader;
  const activeReads = new Set();
  const wrapped = Object.create(base);
  wrapped.transportForTask = (task, context = {}) => base.textTransport === "acp" && isReadRequest(task,context)
    ? "acp" : base.transportForTask(task,context);
  wrapped.healthCheck = async (options = {}) => {
    const health = await base.healthCheck(options);
    if(base.textTransport !== "acp") return health;
    const ready = health.transportHealth?.acp?.available === true && !!host.getApprovedRoute();
    const capabilities = (health.dispatchableCapabilities || CAPABILITY_CATALOG).filter(name => name !== "filesystem_read");
    if (ready) capabilities.push("filesystem_read");
    const profiles = health.dispatchableProfiles?.filter(name => name !== PROFILE);
    if (profiles && ready) profiles.push(PROFILE);
    return {...health,dispatchableCapabilities:capabilities,...(profiles ? {dispatchableProfiles:profiles} : {})};
  };
  wrapped.runTask = async (task, context = {}) => {
    if (base.textTransport !== "acp" || !isReadRequest(task,context)) return base.runTask(task,context);
    if (!allowedTask(task,context)) return failure("ACP_READ_SCOPE_REQUIRED");
    if (!host.getApprovedRoute()) return failure("ACP_READ_ROUTE_NOT_APPROVED");
    if (activeReads.has(task.taskId)) return failure("DUPLICATE_ACTIVE_TASK");
    reader ??= makeReader(host);
    activeReads.add(task.taskId);
    try {
      const result = await reader.runTask(task,context);
      return {...result,metadata:{...result.metadata,transport:"acp"}};
    } finally { activeReads.delete(task.taskId); }
  };
  wrapped.cancel = id => activeReads.has(id) ? reader.cancel(id) : base.cancel(id);
  return wrapped;
}
module.exports = {PROFILE,withScopedReadRoute};
