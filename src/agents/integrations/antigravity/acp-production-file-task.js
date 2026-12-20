"use strict";

const fs = require("node:fs");
const path = require("node:path");
const {isDeepStrictEqual} = require("node:util");
const { HOST_BRIDGE_DISPATCH } = require("../../capability/bridge-dispatch");
const { normalizeWorkerContract, isPathInside } = require("../../../execution/workspace-contract");
const { BASE } = require("./acp-adapter");
const { AcpFileDeliveryCandidate } = require("./acp-file-delivery");
const { PROFILE } = require("./acp-workspace-candidate-adapter");
const { ScopedFileBroker, relativePath } = require("./scoped-file-broker");
const { stagingRoot, digest } = require("./acp-workspace-grant");

const permitted = new Set([...BASE, "coding", "filesystem_read", "filesystem_write"]);
const acceptance = new Set(["exists", "non_empty", "exact_text", "contains", "contains_all"]);
function check(ok, code) {
  if (!ok) throw Object.assign(new Error(code), {code});
}
function sourceName(name) {
  return relativePath(name)===name && !name.split("/").some(part=>/^\.oma-/i.test(part)) && /^[\x20-\x7e]+$/.test(name);
}

function assertWorkspace(projectRoot, workerRoot, cwd, contract) {
  check(typeof cwd === "string" && path.isAbsolute(cwd) && cwd === path.resolve(projectRoot, contract.workspace) &&
    cwd !== workerRoot && isPathInside(workerRoot,cwd), "ACP_FILE_WORKSPACE_MISMATCH");
  check(/^[\x20-\x7e]+$/.test(cwd), "ACP_FILE_WORKSPACE_ENCODING_UNSUPPORTED");
  check(sourceName(path.relative(workerRoot,cwd).split(path.sep).join("/")), "ACP_FILE_WORKSPACE_PROTECTED");
  check(fs.realpathSync(workerRoot) === workerRoot && fs.realpathSync(cwd) === cwd &&
    fs.statSync(cwd).isDirectory(), "ACP_FILE_WORKSPACE_REDIRECTED");
}

// Inspect only declared paths. A missing leaf names a create operation with a
// null baseline. The native guard repeats the actual validation at commit.
function existingFile(workspace, file) {
  const absolute = path.join(workspace, file);
  const parent = path.dirname(absolute);
  check(fs.realpathSync(parent) === parent && fs.statSync(parent).isDirectory(), "ACP_FILE_PARENT_INVALID");
  let stat;
  try { stat = fs.lstatSync(absolute); }
  catch (error) { if (error.code === "ENOENT") return false; throw error; }
  check(stat.isFile() && stat.nlink === 1 && !stat.isSymbolicLink() && fs.realpathSync(absolute) === absolute,
    "ACP_FILE_INPUT_NOT_REGULAR");
  return true;
}

function prepareFileGrant({projectRoot,workerRoot,task,context,deadline,extraReadFiles = [],validate,checkLive}) {
  const contract = normalizeWorkerContract(task.metadata.workerContract);
  assertWorkspace(projectRoot,workerRoot,task.cwd,contract);
  check(contract.acceptance.every(rule => acceptance.has(rule.kind)), "ACP_FILE_UNSUPPORTED_ACCEPTANCE");
  check(contract.allowedChanges.length <= 32 && Array.isArray(extraReadFiles) && extraReadFiles.length <= 128,
    "ACP_FILE_MANIFEST_TOO_LARGE");
  const names = [...new Set([...contract.allowedChanges, ...extraReadFiles])];
  check(names.length <= 128 && new Set(names.map(s=>s.toLowerCase())).size === names.length &&
    names.every(s=>typeof s==="string" && sourceName(s)), "ACP_FILE_MANIFEST_INVALID");
  const reads = names.filter(name=>existingFile(task.cwd,name));
  check(extraReadFiles.every(file=>reads.includes(file)), "ACP_FILE_DECLARED_SOURCE_MISSING");
  const reader = new ScopedFileBroker({version:1, workspace:task.cwd, readFiles:reads, expiresAt:new Date(deadline).toISOString()},
    {auditPath:path.join(stagingRoot, "file-baselines.jsonl")});
  const hashes = new Map();
  let total = 0;
  for (const file of reads) {
    checkLive();
    const source = reader.read(file);
    total += source.bytes;
    check(total <= 2*1024*1024, "ACP_FILE_SNAPSHOT_TOO_LARGE");
    // The existing delivery transport stages UTF-8 text. Reject byte sequences
    // that would change on that round trip (including a stripped BOM).
    check(digest(source.text)===source.sha256,"ACP_FILE_SNAPSHOT_ENCODING_UNSUPPORTED");
    hashes.set(file,source.sha256);
  }
  return { projectRoot, workerRoot, workspace:task.cwd, workerContract:contract, runId:context.runId, taskId:context.taskId,
    readFiles:reads, writeFiles:contract.allowedChanges.map(file=>({path:file,expectedHash:hashes.get(file)??null,allowDelete:false})),
    async validate(result) {
      checkLive();
      const accepted = validate ? await validate(result) : true;
      checkLive();
      return accepted === true;
    }};
}

// Reconstruct the effective requirements of coding_safe from the stored plan.
// The runtime task's decorated prompt may include the scheduler's instructions.
function assertPlannedFileTask(run, task, context) {
  const plan=run?.resolvedPlan, meta=task.metadata, row=plan?.tasks?.find(t=>t.taskId===context.taskId);
  check(run?.runId===context.runId && run.status==="RUNNING" && plan?.planId===meta.planId &&
    row?.role==="owner" && meta.role===row.role && meta.originalTaskId===row.taskId &&
    row.resolvedAssignment?.resolvedOwner==="antigravity" && row.resolvedAssignment.resolvedAgent==="antigravity" &&
    row.executionProfile==="coding_safe" && task.executionProfile===row.executionProfile &&
    !row.reviewPackage && !row.analysisContract && !row.testContract && !row.sessionContract &&
    row.workerContract && isDeepStrictEqual(normalizeWorkerContract(row.workerContract),normalizeWorkerContract(meta.workerContract)) &&
    isDeepStrictEqual([...new Set([...(row.requires??[]),"filesystem_read","filesystem_write","coding"])].sort(),
      [...context.requirements].sort()), "ACP_FILE_PLAN_CHANGED");
}
function createAcpFileTaskAdapter({projectRoot,workerRoot,authorizeTask,isApproved,getRun,runText} = {}) {
  const project = path.resolve(projectRoot ?? path.resolve(__dirname,"../../../.."));
  const permittedRoot = path.resolve(workerRoot ?? path.join(project,"work/agent-workspaces/antigravity"));
  let active;
  return {
    cancel(id) {
      if (!active || active.id !== id || active.controller.signal.aborted) return false;
      active.controller.abort();
      return true;
    },
    async runTask(task,context = {}) {
      const failed = (code,extra = {}) => ({status:code==="CANCELLED"?"CANCELLED":code==="HARD_TIMEOUT"?"TIMEOUT":"ERROR",
        response:"",artifacts:[],error:{code,message:code},metadata:{transport:"acp",...extra}});
      const meta = task?.metadata || {};
      if (context[HOST_BRIDGE_DISPATCH]!==true || context.agentId!=="antigravity" || !context.runId || !context.taskId ||
          meta.originalTaskId!==context.taskId || meta.role!=="owner" || !meta.workerContract || task.executionProfile!=="coding_safe" ||
          [meta,context.metadata].some(m=>m && ["nestedOmaRun","reviewPackage","testContract","analysisContract","sessionContract","acpReadTool"].some(k=>m[k])) ||
          !Array.isArray(context.requirements) || !context.requirements.includes("filesystem_write") ||
          !context.requirements.every(name=>permitted.has(name)) || !Number.isSafeInteger(task.timeoutMs) || task.timeoutMs<1000)
        return failed("ACP_FILE_OWNER_CONTRACT_REQUIRED");
      if (active) return failed("ACP_FILE_BUSY");
      const controller = new AbortController();
      active = {id:task.taskId,controller};
      const abort = () => controller.abort();
      context.abortSignal?.addEventListener("abort",abort,{once:true});
      if (context.abortSignal?.aborted) abort();
      const deadline = Date.now()+Math.min(task.timeoutMs,90000);
      const checkLive = () => {
        check(!controller.signal.aborted,"CANCELLED");
        check(Date.now()<deadline,"HARD_TIMEOUT");
        check(!isApproved || isApproved(context.requirements)===true, "ACP_FILE_APPROVAL_REQUIRED");
      };
      try {
        checkLive();
        const authorizeCommit=()=>{
          checkLive();
          check(typeof getRun==="function","ACP_FILE_RUNSTORE_REQUIRED");
          assertPlannedFileTask(getRun(context.runId),task,context);
          return true;
        };
        authorizeCommit();
        const extension = authorizeTask ? authorizeTask(task,context) : {};
        check(extension && Object.getPrototypeOf(extension)===Object.prototype &&
          Object.keys(extension).every(k=>["readFiles","validate"].includes(k)) &&
          (!extension.validate || typeof extension.validate==="function"), "ACP_FILE_HOST_GRANT_INVALID");
        checkLive();
        const grant = prepareFileGrant({projectRoot:project,workerRoot:permittedRoot,task,context,deadline,
          extraReadFiles:extension.readFiles,validate:extension.validate,checkLive});
        grant.authorizeCommit=authorizeCommit;
        const delivery = runText ? {runTask:(t,c)=>require('./desktop-delivery').deliver(runText,t,c,grant,checkLive,true)} : new AcpFileDeliveryCandidate(grant);
        const remaining = deadline-Date.now();
        if (remaining < 1000) return failed("HARD_TIMEOUT");
        const result = await delivery.runTask({...task, timeoutMs:remaining, executionProfile:PROFILE},
          {...context,abortSignal:controller.signal});
        const {qualificationOnly,scope,...metadata} = result.metadata || {};
        if (result.status==="SUCCESS" && !(metadata.committed && metadata.cleanupComplete && metadata.evidence &&
            metadata.deliveryEvidence && result.artifacts.length===grant.workerContract.outputs.length)) {
          return failed("ACP_FILE_DELIVERY_RECEIPT_MISSING",metadata);
        }
        return {...result,metadata:{...metadata,profile:"coding_safe",transport:"acp",tools:["read_file","write_file"]}};
      } catch(error) {
        const code = typeof error.code==="string" && /^[A-Z0-9_]+$/.test(error.code) ? error.code : "ACP_FILE_TASK_FAILED";
        return failed(code);
      } finally {
        context.abortSignal?.removeEventListener("abort",abort);
        active=null;
      }
    }
  };
}

module.exports = {createAcpFileTaskAdapter,prepareFileGrant,assertPlannedFileTask};
