"use strict";

const {randomUUID} = require("node:crypto");
const {getProjectOperations, executeProjectOperation} = require("../host/project-operations");
const {runRequestedProjectWork, projectTestRunView, cancelProjectTest, receiptStatus} = require("./project-test");

function onlyKeys(obj, keys) {
  return obj && typeof obj === "object" && !Array.isArray(obj) &&
    Object.keys(obj).every(key => keys.includes(key));
}
const validId = id => typeof id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(id);
const validGoal = goal => typeof goal === "string" && goal.trim().length > 0 && goal.length <= 4000;
function requireContract(condition) {
  if (!condition) throw Object.assign(new Error("Use a single AGY owner with a registered project and named operation categories"),
    {code:"PROJECT_OPERATIONS_INVALID_CONTRACT"});
}

function prepareProjectOperations(input) {
  let contract, planId, taskId, planGoal;
  if (onlyKeys(input, ["projectOperations"]) && Object.hasOwn(input, "projectOperations")) {
    contract = input.projectOperations;
    requireContract(onlyKeys(contract, ["project","operations","goal"]));
    planId = "project-operations-" + randomUUID();
    taskId = "select-project-operations";
    planGoal = contract.goal;
  } else {
    requireContract(onlyKeys(input, ["planId","tasks","goal"]) && validId(input.planId) && validGoal(input.goal) &&
      Array.isArray(input.tasks) && input.tasks.length === 1);
    const task = input.tasks[0];
    requireContract(onlyKeys(task, ["taskId","preferredAgent","role","goal","requires","dependsOn","projectOperationsContract"]) &&
      task.role === "owner" && task.preferredAgent === "antigravity" && validId(task.taskId) &&
      (task.dependsOn === undefined || (Array.isArray(task.dependsOn) && task.dependsOn.length === 0)) &&
      onlyKeys(task.projectOperationsContract, ["project"]));
    contract = {project:task.projectOperationsContract.project, operations:task.requires, goal:task.goal};
    ({planId, goal:planGoal} = input);
    taskId = task.taskId;
  }
  const {project, operations, goal} = contract;
  requireContract(validGoal(goal) && Array.isArray(operations) && operations.length >= 1 && operations.length <= 2 &&
    new Set(operations).size === operations.length && operations.every(kind => ["command","test_execution"].includes(kind)));
  const options = getProjectOperations(project);
  const menu = Object.fromEntries(operations.map(kind => [kind, kind === "command" ? options.commands : options.tests]));
  requireContract(operations.every(kind => menu[kind].length > 0));
  const prompt = [
    "Choose the registered project operation best suited to each requested category. Order your choices in the given category order.",
    'Reply with a single JSON object {"choices":[{"kind":"CATEGORY","id":"REGISTERED_ID"}]}. Use the offered IDs. Do not provide command lines or run tools.',
    "Requested categories: " + JSON.stringify(operations), "Registered operations: " + JSON.stringify(menu),
    "Project objective: " + JSON.stringify(goal)
  ].join("\n");
  const plan = {planId, goal:planGoal, tasks:[{taskId, role:"owner", preferredAgent:"antigravity", goal:prompt,
    requires:["structured_response","oma_task_execution"], dependsOn:[]}]};
  return {project, operations, goal, plan, options};
}

function selectedOperations(response, operations, options) {
  if (!onlyKeys(response, ["choices"]) || !Array.isArray(response.choices) || response.choices.length !== operations.length) return null;
  for (const [index, selection] of response.choices.entries()) {
    const kind = operations[index];
    const menu = kind === "command" ? options.commands : options.tests;
    if (!onlyKeys(selection, ["id","kind"]) || selection.kind !== kind || !menu.some(entry => entry.id === selection.id)) return null;
  }
  return response.choices;
}

async function runProjectOperations(gateway, caller, input, waitForCompletion = true,
    {authorizeOperation, binding, executor = executeProjectOperation} = {}) {
  const {project, operations, plan, options} = prepareProjectOperations(input);
  if (typeof authorizeOperation !== "function" || !/^[0-9a-f]{64}$/.test(binding || ""))
    throw Object.assign(new Error("A Host-authorized project operation binding is required"), {code:"PROJECT_OPERATION_NOT_APPROVED"});
  if (!await authorizeOperation()) throw Object.assign(new Error("Unavailable project scope"), {code:"PROJECT_OPERATION_NOT_APPROVED"});
  return runRequestedProjectWork(gateway, caller, {
    field:"projectOperations", plan, initial:{project, operations, binding, choices:[], receipts:[]},
    select:response => selectedOperations(response, operations, options),
    async execute({selection, remaining, signal, save}) {
      const receipts = [];
      let status = "SUCCEEDED";
      save({choices:selection});
      for (const {id, kind} of selection) {
        if (signal.aborted) return {status:"CANCELLED", receipts};
        if (!await authorizeOperation())
          throw Object.assign(new Error("Project authorization was withdrawn"), {code:"PROJECT_OPERATION_NOT_APPROVED"});
        const result = await executor({project, kind:kind === "command" ? "command" : "test", id, signal, timeoutMs:remaining()});
        receipts.push({...result, id, kind});
        save({receipts});
        status = receiptStatus(result);
        if (status !== "SUCCEEDED") break;
      }
      return {status, receipts};
    }
  }, waitForCompletion);
}

const projectOperationsRunView = (run, store) => projectTestRunView(run, store, "projectOperations");
module.exports = {prepareProjectOperations, runProjectOperations, projectOperationsRunView,
  cancelProjectOperations:cancelProjectTest, selectedOperations};
