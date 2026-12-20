"use strict";

const fs = require("node:fs");
const path = require("node:path");
const {createHash} = require("node:crypto");
const {isDeepStrictEqual: same} = require("node:util");
const {spawnSync} = require("node:child_process");
const {HOST_BRIDGE_DISPATCH} = require("../../capability/bridge-dispatch");
const {testContractScopeAllowed, isPathInside} = require("../../../execution/workspace-contract");
const {createAcpSandboxTool, guestTestToolchainBound} = require("./acp-sandbox-task");
const {qualifiedSandboxSupervisor} = require("./windows-sandbox-command");
const {ScopedFileBroker} = require("./scoped-file-broker");

const terminalRequirements = new Set(["command", "transport", "structured_response", "timeout", "cancel", "process_cleanup", "oma_task_execution"]);
const installed = new WeakSet();
const hash = value => createHash("sha256").update(value).digest("hex");
function requireState(condition, code) {
  if (!condition) throw Object.assign(new Error(code), {code});
}

function plannedTask(run, task, context) {
  const plan = run?.resolvedPlan, meta = task.metadata;
  const row = plan?.tasks?.find(item => item.taskId === context.taskId);
  requireState(context[HOST_BRIDGE_DISPATCH] === true && context.agentId === "antigravity" &&
    run?.status === "RUNNING" && run.runId === context.runId && plan.planId === meta?.planId &&
    row?.role === "owner" && meta.role === row.role && row.taskId === meta.originalTaskId &&
    row.resolvedAssignment?.resolvedOwner === "antigravity" && row.resolvedAssignment.resolvedAgent === "antigravity" &&
    !row.executionProfile && !task.executionProfile && !meta.resolvedExecutionProfile &&
    !row.workerContract && !row.analysisContract && !row.sessionContract && !row.reviewsTaskId &&
    !meta.workerContract && !meta.analysisContract && !meta.sessionContract && !meta.reviewPackage &&
    !meta.nestedOmaRun && same(row.requires, context.requirements) && same(meta.testContract, row.testContract),
    "ACP_SANDBOX_HOST_ASSIGNMENT_REQUIRED");
  const test = row.requires.includes("test_execution");
  requireState(test ? row.testContract && testContractScopeAllowed(row) :
    !row.testContract && row.requires.includes("command") && row.requires.every(name => terminalRequirements.has(name)),
    "ACP_SANDBOX_SCOPE_MISMATCH");
  return row;
}

function testSnapshot(cwd, testContract, deadline, projectRoot) {
  const parent = path.join(projectRoot, "work/diagnostics/agy-acp-sandbox-delivery");
  fs.mkdirSync(parent, {recursive:true});
  requireState(fs.realpathSync(parent) === parent, "ACP_SANDBOX_AUDIT_PATH_INVALID");
  const audit = path.join(fs.mkdtempSync(path.join(parent, "request-")), "guard.jsonl");
  const broker = new ScopedFileBroker({version:1, workspace:cwd, readFiles:testContract.testFiles,
    maxFileBytes:1048576, expiresAt:new Date(deadline).toISOString()}, {auditPath:audit, spawn(program, args, options) {
    const input = options.input.replace(/[^\x00-\x7f]/g, ch => "\\u" + ch.charCodeAt(0).toString(16).padStart(4, "0"));
    return spawnSync(program, args, {...options,input});
  }});
  try {
    let bytes = 0;
    const files = testContract.testFiles.map(name => {
      const row = broker.callTool("read_file", {path:name});
      requireState(row.ok && row.sha256 === hash(row.text), "ACP_SANDBOX_SNAPSHOT_REJECTED");
      bytes += Buffer.byteLength(row.text);
      requireState(bytes <= 4 * 1048576, "ACP_SANDBOX_SNAPSHOT_TOO_LARGE");
      return {path:name,text:row.text,sha256:row.sha256};
    });
    return {files, audit};
  } finally { broker.cancel(); }
}

// An optional Integration Contract adapter. The ACP turn may *request* exactly
// one action; only the leased guest and Host receipts supply execution results.
// All authority comes from Host functions supplied at registration, never Plan JSON.
function withAcpSandboxDelivery(base, {getRun, resolveQualifiedSupervisor = () => null,
    isCapabilityApproved = () => false, projectRoot = path.resolve(__dirname, "../../../..")} = {}) {
  if (installed.has(base)) throw Error("ACP_SANDBOX_DELIVERY_ALREADY_INSTALLED");
  const workerRoot = path.join(projectRoot, "work/agent-workspaces/antigravity");
  // Previous ACP grants use this adapter's object identity. Register the new
  // receiver on that object and retain its ordinary routes and cancellations.
  const adapter = base;
  const runText = base.runTask.bind(base), healthCheck = base.healthCheck.bind(base);
  const transportForTask = base.transportForTask.bind(base), cancel = base.cancel.bind(base);
  let active;
  const selected = context => context.requirements?.some(name => name === "command" || name === "test_execution");
  adapter.supportsTestContract = true;
  adapter.transportForTask = (task, ctx = {}) => selected(ctx) ? "acp" : transportForTask(task, ctx);
  adapter.healthCheck = async options => {
    const health = await healthCheck(options);
    const capabilities = (health.dispatchableCapabilities || []).filter(cap => cap !== "command" && cap !== "test_execution");
    let supervisor;
    try { supervisor = resolveQualifiedSupervisor(); } catch { /* no execution backend */ }
    if (health.transportHealth?.acp?.available && qualifiedSandboxSupervisor(supervisor)) {
      for (const cap of ["command", "test_execution"]) {
        if ((cap !== "test_execution" || guestTestToolchainBound(supervisor)) &&
            isCapabilityApproved(cap, supervisor.binding.sha256) === true) capabilities.push(cap);
      }
    }
    return {...health,dispatchableCapabilities:capabilities};
  };
  adapter.cancel = id => {
    if (active?.id !== id) return cancel(id);
    active.controller.abort();
    return true;
  };
  adapter.runTask = async (task, context = {}) => {
    if (!selected(context)) return runText(task, context);
    const resultMeta = {transport:"acp", attemptsCount:0, guestRequests:0};
    const failed = (status, code) => ({status,error:{code,message:code},response:"",artifacts:[],metadata:resultMeta});
    if (active) return failed("ERROR","ACP_SANDBOX_BUSY");
    const controller = new AbortController(), abort = () => controller.abort();
    active = {id:task.taskId,controller};
    context.abortSignal?.addEventListener("abort", abort, {once:true});
    if (context.abortSignal?.aborted) abort();
    try {
      requireState(typeof getRun === "function", "ACP_SANDBOX_HOST_ASSIGNMENT_REQUIRED");
      const row = plannedTask(getRun(context.runId), task, context);
      const capability = row.testContract ? "test_execution" : "command";
      let backend;
      try { backend = resolveQualifiedSupervisor(); } catch { return failed("ERROR", "SANDBOX_INSTANCE_SUPERVISOR_UNAVAILABLE"); }
      if (!qualifiedSandboxSupervisor(backend)) return failed("ERROR","SANDBOX_INSTANCE_SUPERVISOR_NOT_QUALIFIED");
      if (capability === "test_execution" && !guestTestToolchainBound(backend)) return failed("ERROR", "GUEST_NODE_TOOLCHAIN_NOT_BOUND");
      const binding = backend.binding.sha256;
      function checkLive() {
        requireState(!controller.signal.aborted, "CANCELLED");
        requireState(isCapabilityApproved(capability, binding) === true, "ACP_SANDBOX_CAPABILITY_NOT_APPROVED");
        const current = resolveQualifiedSupervisor();
        requireState(current === backend && qualifiedSandboxSupervisor(current) && current.binding.sha256 === binding,
          "ACP_SANDBOX_SUPERVISOR_CHANGED");
        requireState(same(plannedTask(getRun(context.runId),task,context), row), "ACP_SANDBOX_PLAN_CHANGED");
      }
      checkLive();
      requireState(base.textTransport === "acp" && Number.isSafeInteger(task.timeoutMs) && task.timeoutMs >= 1000,
        "ACP_SANDBOX_TRANSPORT_REQUIRED");
      const deadline = Date.now() + Math.min(90000, task.timeoutMs);
      requireState(typeof task.cwd === "string" && path.isAbsolute(task.cwd) && context.cwd === task.cwd &&
        isPathInside(workerRoot, task.cwd) && task.cwd !== workerRoot && fs.realpathSync(task.cwd) === task.cwd &&
        fs.realpathSync(workerRoot) === workerRoot && fs.statSync(task.cwd).isDirectory(), "ACP_SANDBOX_WORKSPACE_DENIED");
      if (row.testContract) requireState(path.resolve(projectRoot, row.testContract.workspace) === task.cwd, "ACP_SANDBOX_WORKSPACE_DENIED");
      const key = hash(JSON.stringify([context.runId, context.taskId, context.agentId, task.cwd]));
      const snapshot = row.testContract ? testSnapshot(task.cwd, row.testContract, deadline, projectRoot) : {files:[]};
      const tool = createAcpSandboxTool({capability, testContract:row.testContract, resolveQualifiedSupervisor:() => backend,
        context:{taskId:key,workspace:{id:key,files:snapshot.files},contractWorkspace:row.testContract?.workspace,
          deadlineAtMs:deadline,signal:controller.signal}});
      resultMeta.snapshotAudit = snapshot.audit;
      resultMeta.supervisorBinding = binding;
      resultMeta.snapshotId = key;
      const prompt = (row.testContract
        ? 'Request the Host-assigned Node test operation. Return exactly {"tool":"run_tests","arguments":{}}.'
        : 'Request one command inside the offline Windows guest. Return a JSON object with tool "run_command" and arguments {shell, command, cwd, timeoutMs}. shell must be cmd or powershell, cwd is ".", timeoutMs is 1..90000. The guest has an empty workspace.') +
        "\nUse the structured reply only. Do not run tools or claim a result. Task: " + JSON.stringify(row.goal);
      const remaining = deadline - Date.now();
      requireState(remaining >= 1000, "HARD_TIMEOUT");
      resultMeta.attemptsCount++;
      const turn = await runText({taskId:task.taskId, prompt, timeoutMs:remaining, metadata:{role:"owner"}},
        {agentId:"antigravity", runId:context.runId, taskId:context.taskId, [HOST_BRIDGE_DISPATCH]:true,
          requirements:["structured_response"], abortSignal:controller.signal});
      if (turn.status !== "SUCCESS") return {...turn, metadata:{...turn.metadata,...resultMeta}};
      const evidence = turn.metadata;
      requireState(evidence?.transport === "acp" && evidence.cwdPolicy === "HOST_EMPTY_ISOLATED_WORKSPACE" &&
        evidence.attemptsCount === 1 && evidence.lifecycle?.trustedTerminalResult && evidence.toolFree?.passed &&
        evidence.authEvidenceCount === 0 && evidence.settled && evidence.noResidualProcesses &&
        evidence.processTree?.complete && evidence.processTree.residualCount === 0, "ACP_SANDBOX_MODEL_RECEIPT_INVALID");
      resultMeta.modelEvidence = evidence.evidence;
      checkLive();
      requireState(Date.now() < deadline, "HARD_TIMEOUT");
      let action;
      try { action = JSON.parse(turn.response); } catch { throw Error("ACP_SANDBOX_INVALID_ACTION"); }
      requireState(action && same(Object.keys(action).sort(), ["arguments","tool"]) && action.tool === tool.name,
        "ACP_SANDBOX_INVALID_ACTION");
      resultMeta.guestRequests++;
      const run = await tool.invoke(action.arguments);
      if (run.status !== "COMPLETED" && run.status !== "SUCCESS") {
        const failure = failed(["CANCELLED","TIMEOUT"].includes(run.status) ? run.status : "ERROR", run.error?.code || "GUEST_OPERATION_FAILED");
        failure.metadata = {...resultMeta,...run.metadata,guestStatus:run.status,cleanup:run.cleanup ?? run.metadata?.cleanup};
        return failure;
      }
      checkLive();
      if (capability === "test_execution") return {...run,response:JSON.stringify(run.metadata.testExecution),artifacts:[],
        metadata:{...resultMeta,...run.metadata}};
      const command = {exitCode:run.exitCode,stdout:run.stdout,stderr:run.stderr};
      return {status:run.exitCode === 0 ? "SUCCESS" : "ERROR", response:JSON.stringify(command), artifacts:[],
        ...(run.exitCode === 0 ? {} : {error:{code:"GUEST_COMMAND_NONZERO",message:"Guest command returned a nonzero exit code"}}),
        metadata:{...resultMeta,guestExitCode:run.exitCode,cleanup:run.cleanup}};
    } catch (error) {
      const code = error.code || error.message;
      return failed(code === "CANCELLED" ? "CANCELLED" : code === "HARD_TIMEOUT" ? "TIMEOUT" : "ERROR",
        /^[A-Z][A-Z0-9_]{1,80}$/.test(code) ? code : "ACP_SANDBOX_DELIVERY_FAILED");
    } finally {
      context.abortSignal?.removeEventListener("abort", abort);
      active = null;
    }
  };
  installed.add(adapter);
  return adapter;
}
module.exports = {withAcpSandboxDelivery};
