"use strict";

const path = require("node:path");
const { isDeepStrictEqual } = require("node:util");
const { FileRunStore } = require("../../../plan/file-run-store");
const { HOST_BRIDGE_DISPATCH } = require("../../capability/bridge-dispatch");
const { sessionScopeAllowed, normalizeSessionContract } = require("../../../execution/session-contract");
const { createAcpSessionCandidate } = require("./acp-task-session");
const { executeTurn } = require("./acp-session-wire");

const root = path.resolve(__dirname,"../../../..");
const fail = code => ({status:"ERROR",output:"",error:{code,message:code},metadata:{transport:"acp"}});

// Load the authorized follow-ups from OMA's running plan. A transport caller
// can neither choose a provider session ID nor continue another owner's task.
function authorizedContract(store, task, context) {
  const meta = task.metadata;
  if (!context[HOST_BRIDGE_DISPATCH] || context.agentId !== "antigravity" || !context.runId ||
      !meta || meta.role !== "owner" || meta.originalTaskId !== context.taskId ||
      !sessionScopeAllowed({...meta,requirements:context.requirements,executionProfile:task.executionProfile}) ||
      meta.reviewPackage || meta.nestedOmaRun) throw Error("SESSION_HOST_SCOPE_REQUIRED");
  const run = store.getRun(context.runId);
  const plan = run?.resolvedPlan;
  const row = plan?.tasks.find(t => t.taskId === context.taskId);
  if (run?.status !== "RUNNING" || run.runId !== context.runId || plan?.planId !== meta.planId ||
      row?.resolvedAssignment?.resolvedOwner !== context.agentId || row.resolvedAssignment.resolvedAgent !== context.agentId ||
      !sessionScopeAllowed(row) || !row.sessionContract ||
      (meta.sessionContract && !isDeepStrictEqual(meta.sessionContract,row.sessionContract))) throw Error("SESSION_HOST_BINDING_MISMATCH");
  return normalizeSessionContract(row.sessionContract);
}

function createAcpSessionDelivery({stateRoot = path.join(root,"work/runtime/acp-host-sessions"),
  runStoreDir = process.env.OMA_RUN_STORE_DIR || path.join(root,"work/run-store"), getApprovedRoute} = {}) {
  const store = new FileRunStore({dir:runStoreDir});
  const approval = () => {
    const grant = getApprovedRoute?.();
    return grant?.transport === "acp" && grant.capabilities?.includes("persistent_session") &&
      typeof grant.evidenceId === "string" && grant.evidenceId ? grant.evidenceId : null;
  };
  const active = new Map();
  return {
    supportsSessionContract:true,
    cancel(taskId) {return active.get(taskId)?.cancel(taskId) ?? false;},
    async runTask(task, context = {}) {
      const accepted = approval();
      if (!accepted) return fail("ACP_SESSION_ROUTE_NOT_APPROVED");
      let contract;
      try {contract=authorizedContract(store,task,context);} catch(e){return fail(e.message);}
      if (active.size) return fail("SESSION_SERIAL_ONLY");
      const candidate = createAcpSessionCandidate({stateRoot,wire:async wire => {
        if(approval() !== accepted) throw Error("ACP_SESSION_ROUTE_CHANGED");
        return executeTurn(wire);
      }});
      active.set(task.taskId,candidate);
      try {
        const result=await candidate.runTask({...task,metadata:{...task.metadata,sessionContract:contract}},context);
        if(approval() !== accepted)return fail("ACP_SESSION_ROUTE_CHANGED");
        return {...result,metadata:{...result.metadata,transport:"acp",sessionEvidenceId:accepted}};
      } catch(e) {return fail(/^[A-Z0-9_]+$/.test(e.message)?e.message:"ACP_SESSION_DELIVERY_FAILED");}
      finally {active.delete(task.taskId);}
    }
  };
}

module.exports = {createAcpSessionDelivery,authorizedContract};
