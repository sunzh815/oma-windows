"use strict";

const path = require("node:path");
const {randomUUID} = require("node:crypto");
const {isDeepStrictEqual} = require("node:util");
const {assertCoordinator, assertTopLevel, coordinatorIdentity} = require("../gateway/external-coordinator-gateway");
const {runApprovedNodeTests} = require("../host/project-node-test");
const profiles = require("../../config/project-tests.json");
const root = path.resolve(__dirname, "../..");
const active = new WeakMap(); // Registry refreshes share the same RunStore.
const taskId = "request-project-test";

function projectTestPlan(input) {
  const id = input?.projectTest;
  if (!isDeepStrictEqual(Object.keys(input || {}), ["projectTest"]) ||
      typeof id !== "string" || !Object.hasOwn(profiles, id)) {
    throw Object.assign(new Error("Select a Host-approved projectTest by ID only"), {code:"PROJECT_TEST_NOT_APPROVED"});
  }
  const profile = {...profiles[id], id, workspace:path.resolve(root, profiles[id].workspace)};
  const action = {action:"run_project_tests", suite:id};
  const goal = "Request the assigned project tests from the OMA Host. Reply with exactly this JSON object: " +
    JSON.stringify(action) + ". The Host will execute the tests and record the results.";
  const plan = {planId:"project-test-" + randomUUID(), goal, tasks:[{taskId, goal, role:"owner",
    preferredAgent:"antigravity", requires:["structured_response","oma_task_execution"], dependsOn:[]}]};
  return {plan, profile, action};
}

function trustedAcpOutput(record, expectedTaskId) {
  const task = record.executionResult?.tasks?.[0];
  const meta = task?.metadata;
  if (record.status !== "SUCCEEDED" || record.executionResult.tasks.length !== 1 ||
      task.taskId !== expectedTaskId || task.agentId !== "antigravity" || task.status !== "SUCCESS" ||
      meta?.transport !== "acp" || meta.attemptsCount !== 1 || !meta.lifecycle?.trustedTerminalResult ||
      meta.toolFree?.passed !== true || meta.authEvidenceCount !== 0 || !meta.settled ||
      !meta.processTree?.complete || meta.processTree.residualCount !== 0) return null;
  try { return JSON.parse(task.output); }
  catch { return null; }
}

function projectTestRunView(run, store, field = "projectTest") {
  if (!run?.runId) return run;
  const state = store?.getRun(run.runId)?.[field];
  if (!state) return run;
  return {...run, status:state.status, requestStatus:state.requestStatus || run.status, finishedAt:state.finishedAt || null, [field]:state};
}

function cancelProjectTest(store, runId) {
  const controller = active.get(store)?.get(runId);
  if (!controller) return false;
  controller.abort();
  return true;
}

async function runRequestedProjectWork(gateway, caller, {plan, field, initial, select, execute}, waitForCompletion) {
  const context = gateway.caller(caller);
  assertCoordinator(context);
  assertTopLevel(caller);
  const host = gateway.planHost, store = host.runStore;
  const created = host.runPlan(plan);
  if (created.status !== "READY_FOR_SCHEDULER") return created;
  const {runId} = created;
  host.setRunAttribution(runId, {createdBy:coordinatorIdentity(context)});
  const controller = new AbortController();
  if (!active.has(store)) active.set(store, new Map());
  const jobs = active.get(store);
  jobs.set(runId, controller);
  let state = {...initial, status:"RUNNING", stage:"REQUESTING",
    requester:"antigravity", transport:"acp", executor:"oma_host"};
  function save(update) {
    state = {...state, ...update};
    store.updateRun(runId, record => {
      record[field] = state;
      // While a worker is running, the scheduler owns its state. Once it has
      // returned, all RunStore readers must see the outcome of the whole job.
      if (state.requestStatus || state.finishedAt) {
        record.status = state.status;
        record.finishedAt = state.finishedAt || null;
        if (record.executionResult) {
          record.executionResult.status = state.status;
          record.executionResult.finishedAt = record.finishedAt;
        }
      }
    });
  }
  const view = () => projectTestRunView(gateway.getRun(caller, runId), store, field);
  const deadline = performance.now() + 90000;
  async function finish() {
    try {
      save({});
      const record = await host.executeRun(runId);
      state.requestStatus = record.status;
      const selection = select(trustedAcpOutput(record, plan.tasks[0].taskId));
      if (controller.signal.aborted || record.status === "CANCELLED") {
        save({status:"CANCELLED", stage:"REQUEST_CANCELLED"});
      } else if (!selection) {
        save({status:"FAILED", stage:"REQUEST_FAILED", reason:record.executionResult?.tasks?.[0]?.error?.code ||
          record.executionResult?.error?.code || "PROJECT_TEST_REQUEST_INVALID"});
      } else {
        const remaining = () => {
          const ms = Math.floor(deadline - performance.now());
          if (ms < 1) throw Object.assign(new Error("Task deadline reached"), {code:"PROJECT_TEST_DEADLINE"});
          return ms;
        };
        save({stage:"EXECUTING"});
        save({...await execute({selection, remaining, signal:controller.signal, save}), stage:"FINISHED"});
      }
    } catch (error) {
      save({status:"FAILED", stage:"ERROR", reason:error.code || error.message});
    } finally {
      jobs.delete(runId);
      save({finishedAt:new Date().toISOString()});
    }
    return view();
  }
  const completion = finish();
  if (waitForCompletion) return completion;
  void completion.catch(error => process.stderr.write("Project test persistence error: " + error.message + "\n"));
  return view();
}

function receiptStatus(receipt) {
  if (receipt.status === "PASS" && receipt.cleanupComplete && receipt.exitCode === 0) return "SUCCEEDED";
  return receipt.status === "CANCELLED" ? "CANCELLED" : "FAILED";
}

async function runProjectTest(gateway, caller, input, waitForCompletion, executeTests = runApprovedNodeTests) {
  const {profile, action, plan} = projectTestPlan(input);
  return runRequestedProjectWork(gateway, caller, {
    plan, field:"projectTest", initial:{id:profile.id, sourceRunId:profile.sourceRunId, receipt:null},
    select:response => isDeepStrictEqual(response, action) ? action : null,
    async execute({remaining, signal}) {
      const receipt = await executeTests({profile:{...profile, timeoutMs:Math.min(remaining(), profile.timeoutMs)}, signal});
      return {status:receiptStatus(receipt), receipt};
    }
  }, waitForCompletion);
}

module.exports = {projectTestPlan, runProjectTest, projectTestRunView, cancelProjectTest, runRequestedProjectWork, receiptStatus};
