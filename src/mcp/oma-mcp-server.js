"use strict";

const {assertCoordinator} = require("../gateway/external-coordinator-gateway");
const {projectTestPlan, runProjectTest, projectTestRunView, cancelProjectTest} = require("../workflow/project-test");
const {isProjectOperationsPlan, withProjectOperationScopes, admitProjectOperations} = require("../workflow/project-operation-admission");
const {runProjectOperations, projectOperationsRunView, cancelProjectOperations} = require("../workflow/project-operations");

const TOOL_DEFINITIONS = Object.freeze([
  ["oma_get_capabilities", "Inspect registered bridges. Use dispatchableCapabilities and any contractScopes for routing. verifiedCapabilities describes qualification evidence matching the observed runtime.", []],
  ["oma_validate_plan", "Resolve fixed workers using registered bridges, previously authorized operations, roles and profiles. For an advertised AGY projectOperationsContract, use plan.projectOperations with project, goal and operations (command, test_execution or both).", ["plan"]],
  ["oma_run_plan", "Execute an already-valid plan. For a Host-approved Windows test suite, supply only plan.projectTest (e.g. cartons). AGY requests it over ACP and the Host executes pinned inputs. Do not use from worker or reviewer sessions. Set waitForCompletion to false to monitor or cancel.", ["plan"]],
  ["oma_get_run", "Inspect run and task state without adapter-private data.", ["runId"]],
  ["oma_cancel_run", "Cancel an active OMA run. Do not use from worker or reviewer sessions.", ["runId"]],
  ["oma_get_task_result", "Read one normalized task result. A bounded Node test task includes its observed exit code, outcome, per-file hashes and test counts.", ["runId", "taskId"]],
  ["oma_get_artifacts", "List task artifacts for a completed or active run.", ["runId"]],
]);

class OmaMcpServer {
  constructor({ gateway, clientContext }) { if (!gateway || !clientContext) throw new TypeError("gateway and configured clientContext are required"); this.gateway = gateway; this.clientContext = clientContext; }
  listTools() {
    return TOOL_DEFINITIONS.map(([name, description, required]) => ({
      name,
      description,
      inputSchema: {
        type: "object",
        properties: {
          ...Object.fromEntries(required.map((key) => [key, {}])),
          ...(required.includes("plan") ? { plan: { type: "object", description: "A plan has planId, goal and tasks. When a worker advertises the testContract scope, use an owner task requiring test_execution, filesystem_read and command. Supply testContract.workspace (the assigned worker workspace relative to the project) and testContract.testFiles (an explicit list of Node test files relative to that workspace). For a worker advertising sessionContract, use a text-only owner task requiring persistent_session. Put the first prompt in goal and 1 to 3 subsequent prompts in sessionContract.followUps. The Host assigns the session ID." } } : {}),
          ...(name === "oma_run_plan" ? { waitForCompletion: { type: "boolean", description: "Defaults to true. False returns a RUNNING run that can be monitored or cancelled." } } : {}),
        },
        required,
      },
    }));
  }
  async callTool(name, args = {}) {
    switch (name) {
      case "oma_get_capabilities": return withProjectOperationScopes(await this.gateway.getCapabilities(this.clientContext), this.gateway);
      case "oma_validate_plan": {
        if (isProjectOperationsPlan(args.plan)) {
          const {prepared,route} = await admitProjectOperations(this.gateway,this.clientContext,args.plan);
          const result = this.gateway.validatePlan(this.clientContext,prepared.plan);
          return {...result, projectOperationsContract:{project:route.project,operations:prepared.operations,
            requester:"antigravity",executor:"oma_host",evidenceRunId:route.evidenceRunId}};
        }
        return this.gateway.validatePlan(this.clientContext, args.plan && Object.hasOwn(args.plan,"projectTest")
          ? projectTestPlan(args.plan).plan : args.plan);
      }
      case "oma_run_plan": {
        if (isProjectOperationsPlan(args.plan)) {
          const {authorizeOperation,route} = await admitProjectOperations(this.gateway,this.clientContext,args.plan);
          return runProjectOperations(this.gateway,this.clientContext,args.plan,args.waitForCompletion !== false,
            {authorizeOperation, binding:route.binding});
        }
        if (args.plan && Object.hasOwn(args.plan,"projectTest")) return runProjectTest(this.gateway, this.clientContext, args.plan, args.waitForCompletion !== false);
        return this.gateway.runPlan(this.clientContext, args.plan, { waitForCompletion: args.waitForCompletion !== false });
      }
      case "oma_get_run": {
        const store = this.gateway.planHost?.runStore;
        const run = await this.gateway.getRun(this.clientContext, args.runId);
        return projectOperationsRunView(projectTestRunView(run,store),store);
      }
      case "oma_cancel_run": {
        const store = this.gateway.planHost?.runStore;
        const record = store?.getRun(args.runId);
        if (record?.projectTest || record?.projectOperations) {
          assertCoordinator(this.gateway.caller(this.clientContext));
          const stopped = record.projectOperations ? cancelProjectOperations(store,args.runId) : cancelProjectTest(store,args.runId);
          const request = await this.gateway.cancelRun(this.clientContext,args.runId);
          return stopped ? {...request, cancelled:true, status:"CANCELLING"} : request;
        }
        return this.gateway.cancelRun(this.clientContext, args.runId);
      }
      case "oma_get_task_result": {
        const task = this.gateway.getTaskResult(this.clientContext, args.runId, args.taskId);
        if (!task) return task;
        const run = this.gateway.planHost?.runStore?.getRun(args.runId);
        return run?.projectOperations && run.executionResult?.tasks?.some(t => t.taskId === args.taskId)
          ? {...task, projectOperations:run.projectOperations} : task;
      }
      case "oma_get_artifacts": return this.gateway.getArtifacts(this.clientContext, args.runId);
      default: throw Object.assign(new Error(`Unknown MCP tool: ${name}`), { code: "MCP_TOOL_NOT_FOUND" });
    }
  }
}

module.exports = { OmaMcpServer, TOOL_DEFINITIONS };
