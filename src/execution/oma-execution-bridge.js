"use strict";

const path = require("node:path");
const fs = require("node:fs");
const { randomUUID } = require("node:crypto");
const { isPathInside, normalizeWorkerContract, normalizeTestContract, testContractScopeAllowed } = require("./workspace-contract.js");
const { taskOperations } = require("../agents/capability/bridge-dispatch.js");
const { validateReviewPackage } = require("../workflow/tool-free-review.js");

function clone(value) { return JSON.parse(JSON.stringify(value)); }
function lastText(messages) { return (messages || []).filter((message) => message.role === "user").flatMap((message) => Array.isArray(message.content) ? message.content : []).filter((block) => block?.type === "text").map((block) => block.text).join("\n"); }
function taskIdFromPrompt(prompt) { return /^# Task: (.+)$/m.exec(prompt)?.[1] || "unidentified-task"; }
function normalizedStatus(result, schedulerStatus, cancelled) {
  if (cancelled || result?.status?.code === "cancelled") return "CANCELLED";
  if (result?.status?.code === "timeout" || result?.errorInfo?.code === "timeout") return "TIMEOUT";
  if (schedulerStatus === "blocked" || schedulerStatus === "skipped") return schedulerStatus.toUpperCase();
  return result?.success ? "SUCCESS" : "ERROR";
}

class OmaExecutionBridge {
  get supportsBoundedReviewPreparation() { return typeof this.reviewPackageFactory === "function"; }

  constructor({ runtimeRegistry, projectRoot = path.resolve(__dirname, "..", ".."), cwd = projectRoot, workerWorkspaceRoot = null, timeoutMs = 30_000, maxConcurrency = 2, loadCore, capabilityGate = null, reviewPackageFactory = null, workerMaxRetries = null } = {}) {
    if (!runtimeRegistry) throw new TypeError("runtimeRegistry is required");
    this.runtimeRegistry = runtimeRegistry;
    this.projectRoot = projectRoot;
    this.cwd = cwd;
    this.workerWorkspaceRoot = workerWorkspaceRoot;
    this.timeoutMs = timeoutMs;
    this.maxConcurrency = maxConcurrency;
    this.capabilityGate = capabilityGate;
    this.reviewPackageFactory = reviewPackageFactory;
    this.workerMaxRetries = workerMaxRetries;
    this.loadCore = loadCore || (() => import("@open-multi-agent/core"));
    this.runs = new Map();
  }

  prepare(resolvedPlan, { runId = randomUUID() } = {}) {
    if (!resolvedPlan?.planId || !Array.isArray(resolvedPlan.tasks)) throw new TypeError("A resolved plan with tasks is required");
    const tasks = resolvedPlan.tasks.map((task) => {
      const assignment = task.resolvedAssignment;
      const agentId = assignment?.resolvedOwner || assignment?.resolvedReviewer || assignment?.resolvedAgent;
      if (!task.taskId || !agentId) throw new TypeError(`Resolved owner/reviewer missing for task ${task.taskId || "unknown"}`);
      if (!this.runtimeRegistry.resolve(agentId)) throw Object.assign(new Error(`UNKNOWN_RUNTIME: ${agentId}`), { code: "UNKNOWN_RUNTIME" });
      return {
        taskId: task.taskId,
        goal: task.goal,
        role: task.role,
        reviewsTaskId: task.reviewsTaskId || null,
        dependsOn: [...(task.dependsOn || [])],
        agentId,
        requirements: [...(task.requires || [])],
        executionProfile: task.executionProfile || null,
        workerContract: task.workerContract ? normalizeWorkerContract(task.workerContract) : null,
        ...(task.testContract ? { testContract: normalizeTestContract(task.testContract) } : {}),
        policyEvidence: clone(assignment.eligibilityEvidence || {}),
        omaTask: {
          title: task.taskId,
          description: task.goal,
          assignee: agentId,
          dependsOn: [...(task.dependsOn || [])],
          role: task.role,
          metadata: { originalTaskId: task.taskId, planId: resolvedPlan.planId, runId, owner: agentId, role: task.role, dependencies: [...(task.dependsOn || [])] },
        },
      };
    });
    return Object.freeze({ runId, planId: resolvedPlan.planId, goal: resolvedPlan.goal, tasks: Object.freeze(tasks), resolvedPlan: clone(resolvedPlan) });
  }

  async execute(resolvedPlanOrPrepared, options = {}) {
    const prepared = resolvedPlanOrPrepared?.tasks?.every((task) => task?.omaTask) ? resolvedPlanOrPrepared : this.prepare(resolvedPlanOrPrepared, options);
    if (this.runs.has(prepared.runId)) throw new Error(`Run already exists: ${prepared.runId}`);
    const policy = options.dispatchPolicy || this.capabilityGate;
    if (policy) {
      const preflight = await policy.preflightResolvedPlan(prepared);
      if (!preflight.allowed) {
        const now = new Date().toISOString();
        const run = { runId: prepared.runId, planId: prepared.planId, status: "POLICY_DENIED", tasks: prepared.tasks.map((task) => ({ taskId: task.taskId, agentId: task.agentId, status: "POLICY_DENIED", output: "", artifacts: [], usage: null, durationMs: 0, error: { code: "CAPABILITY_GATE_DENIED", message: "Capability Gate denied routing" }, policyGate: preflight.tasks.find((entry) => entry.taskId === task.taskId)?.decision || null })), totalUsage: null, startedAt: now, finishedAt: now, trace: [], capabilityGate: preflight };
        this.runs.set(prepared.runId, { runId: prepared.runId, status: run.status, prepared, result: run, events: [] });
        return clone(run);
      }
    }
    const controller = new AbortController();
    const state = { runId: prepared.runId, status: "RUNNING", controller, prepared, policy, direct: Boolean(options.dispatchPolicy), startedAt: new Date().toISOString(), events: [], taskTitles: new Map(), eventSequence: 0, runtimeResults: new Map() };
    this.runs.set(prepared.runId, state);
    try {
      const { OpenMultiAgent } = await this.loadCore();
      const orchestrator = new OpenMultiAgent({ maxConcurrency: this.maxConcurrency, onProgress: (event) => {
        if (event.type === "task_start" && event.task && event.data?.title) state.taskTitles.set(event.task, event.data.title);
        state.events.push({ sequence: ++state.eventSequence, type: event.type, task: event.task || null, taskTitle: event.data?.title || state.taskTitles.get(event.task) || null, at: Date.now() });
      } });
      const agentIds = [...new Set(prepared.tasks.map((task) => task.agentId))];
      const team = orchestrator.createTeam(`plan-${prepared.planId}`, { name: `plan-${prepared.planId}`, sharedMemory: false, agents: agentIds.map((agentId) => this.#agentConfig(agentId, prepared, controller.signal, state)) });
      const result = await orchestrator.runTasks(team, prepared.tasks.map((task) => task.omaTask), { runId: prepared.runId, abortSignal: controller.signal });
      const tasks = prepared.tasks.map((task) => {
        const schedulerTask = result.tasks?.find((entry) => entry.title === task.taskId);
        const agentResult = schedulerTask ? result.taskResults?.get(schedulerTask.id) : undefined;
        const runtimeResult = state.runtimeResults.get(task.taskId);
        return { taskId: task.taskId, agentId: task.agentId, status: normalizedStatus(agentResult, schedulerTask?.status, controller.signal.aborted), output: agentResult?.output || "", artifacts: runtimeResult?.artifacts || [], usage: agentResult?.tokenUsage || null, durationMs: schedulerTask?.metrics?.durationMs ?? null, error: runtimeResult?.error || (agentResult?.success === false ? { message: agentResult.output } : null), schedulerStatus: schedulerTask?.status || null, metadata: runtimeResult?.metadata || null };
      });
      for (const task of tasks) {
        const source = prepared.tasks.find((candidate) => candidate.taskId === task.taskId);
        if (task.usage === null && source.dependsOn.some((dependency) => tasks.find((candidate) => candidate.taskId === dependency)?.status !== "SUCCESS")) task.status = "BLOCKED";
      }
      const status = controller.signal.aborted ? "CANCELLED" : result.success ? "SUCCEEDED" : "FAILED";
      const run = { runId: prepared.runId, planId: prepared.planId, status, tasks, totalUsage: result.totalTokenUsage || null, startedAt: state.startedAt, finishedAt: new Date().toISOString(), trace: state.events };
      state.status = status; state.result = run; return clone(run);
    } catch (cause) {
      const run = { runId: prepared.runId, planId: prepared.planId, status: controller.signal.aborted ? "CANCELLED" : "FAILED", tasks: [], totalUsage: null, startedAt: state.startedAt, finishedAt: new Date().toISOString(), error: { code: cause?.code || "OMA_EXECUTION_ERROR", message: cause?.message || String(cause) }, trace: state.events };
      state.status = run.status; state.result = run; return clone(run);
    }
  }

  async cancel(runId) {
    const state = this.runs.get(runId);
    if (!state || state.status !== "RUNNING") return false;
    state.controller.abort();
    await this.runtimeRegistry.cancelRun(runId);
    return true;
  }

  getStatus(runId) { const state = this.runs.get(runId); return state ? clone({ runId, status: state.status, result: state.result || null, trace: state.events }) : null; }

  #workspace(task) {
    if (task.testContract) {
      if (!this.workerWorkspaceRoot || !testContractScopeAllowed(task)) {
        throw Object.assign(new Error("Read-only test owner and a configured workspace root required"), { code: "TEST_CONTRACT_SCOPE_REQUIRED" });
      }
      if (this.runtimeRegistry.resolve(task.agentId)?.adapter.supportsTestContract !== true) {
        throw Object.assign(new Error("Worker cannot validate a test contract"), { code: "TEST_CONTRACT_UNSUPPORTED" });
      }
    }
    const workspaceContract = task.testContract || task.workerContract;
    const target = workspaceContract && path.resolve(this.cwd, workspaceContract.workspace);
    if (!this.workerWorkspaceRoot) return target || this.cwd;
    const root = path.resolve(this.workerWorkspaceRoot, task.agentId);
    if (path.dirname(root) !== path.resolve(this.workerWorkspaceRoot) || target && (!path.relative(root, target) || !isPathInside(root, target))) {
      throw Object.assign(new Error("Workspace is outside the Host-configured worker root"), { code: "WORKSPACE_OUT_OF_SCOPE" });
    }
    // A redirected root or ancestor must never become the worker's workspace.
    const workspace = target || root;
    for (let cursor = workspace; ; cursor = path.dirname(cursor)) {
      if (fs.existsSync(cursor) && fs.lstatSync(cursor).isSymbolicLink()) throw Object.assign(new Error("Workspace contains a redirected directory"), { code: "WORKSPACE_OUT_OF_SCOPE" });
      if (cursor === path.dirname(cursor)) break;
    }
    if (target) {
      if (!fs.statSync(target).isDirectory() || !isPathInside(fs.realpathSync(root), fs.realpathSync(target))) throw Object.assign(new Error("Invalid Worker workspace"), { code: "WORKSPACE_OUT_OF_SCOPE" });
      return target;
    }
    fs.mkdirSync(root, { recursive: true });
    return fs.mkdtempSync(path.join(root, "task-"));
  }

  #agentConfig(agentId, prepared, signal, state) {
    const registry = this.runtimeRegistry;
    const bridge = this;
    return {
      name: agentId, model: "host-runtime", maxTurns: 1, tools: [],
      adapter: {
        name: `runtime:${agentId}`,
        async chat(messages, options) {
          const prompt = lastText(messages); const taskId = taskIdFromPrompt(prompt);
          const task = prepared.tasks.find((entry) => entry.taskId === taskId);
          if (task?.agentId !== agentId) throw new Error("No matching Host task assigned to this Worker");
          const metadata = task ? { planId: prepared.planId, originalTaskId: task.taskId, role: task.role } : {};
          if (task?.workerContract) metadata.workerContract = clone(task.workerContract);
          if (task?.testContract) metadata.testContract = clone(task.testContract);
          const resolvedProfile = task.executionProfile && state.policy?.registry?.profiles?.[task.executionProfile];
          if (resolvedProfile) metadata.resolvedExecutionProfile = clone(resolvedProfile);
          if (bridge.workerMaxRetries === 0) metadata.maxRetries = 0;
          const requirements = state.direct ? taskOperations(task, resolvedProfile) : task.requirements;
          const boundedReview = requirements.includes("tool_free_review") || task.executionProfile === "reviewer_safe";
          let taskCwd;
          try {
            taskCwd = bridge.#workspace(task);
            if (boundedReview || (task.role === "reviewer" && bridge.reviewPackageFactory)) {
              const reviewedTask = prepared.tasks.find((entry) => entry.taskId === task.reviewsTaskId);
              const reviewedResult = state.runtimeResults.get(task.reviewsTaskId);
              if (boundedReview && (task.role !== "reviewer" || reviewedTask?.role !== "owner" || reviewedTask.agentId === agentId
                || !task.dependsOn.includes(task.reviewsTaskId) || !reviewedResult)) {
                throw Object.assign(new Error("A bounded reviewer requires an independent, completed owner task"), { code: "INDEPENDENT_REVIEW_OWNER_REQUIRED" });
              }
              metadata.reviewedOwnerAgentId = reviewedTask?.agentId;
              const reviewPackage = await bridge.reviewPackageFactory?.({ prepared, reviewerTask: task, reviewedTask, reviewedResult, runtimeResults: state.runtimeResults });
              if (boundedReview && reviewPackage?.taskId !== task.taskId) {
                throw Object.assign(new Error("A Host review package bound to this task is required"), { code: "REVIEW_PACKAGE_REQUIRED" });
              }
              metadata.reviewPackage = boundedReview ? validateReviewPackage(reviewPackage) : reviewPackage;
            }
          } catch (error) {
            state.runtimeResults.set(taskId, { status: "ERROR", error: { code: error.code || "TASK_PREPARATION_FAILED", message: error.message } });
            throw error;
          }
          const runtimeTimeout = registry.resolve(agentId)?.defaults?.timeoutMs ?? bridge.timeoutMs;
          if (!Number.isInteger(runtimeTimeout) || runtimeTimeout < 1000 || runtimeTimeout > 300000) throw new Error('Invalid Host runtime timeout');
          const outcome = await registry.runTask({ runId: prepared.runId, taskId, agentId, goal: prompt, cwd: taskCwd, timeoutMs: runtimeTimeout, executionProfile: task.executionProfile, requirements, metadata, abortSignal: options.abortSignal || signal }, { direct: state.direct });
          state.runtimeResults.set(taskId, outcome);
          if (outcome.status !== "SUCCESS") { const failure = new Error(outcome.error?.message || `Runtime returned ${outcome.status}`); failure.code = outcome.status === "TIMEOUT" ? "timeout" : outcome.status === "CANCELLED" ? "cancelled" : outcome.error?.code; throw failure; }
          return { id: `${prepared.runId}:${taskId}`, content: [{ type: "text", text: outcome.output }], model: options.model, stop_reason: "end_turn", usage: outcome.usage || { input_tokens: 0, output_tokens: 0 } };
        },
        async *stream(messages, options) { const result = await this.chat(messages, options); if (result.content[0]?.text) yield { type: "text", data: result.content[0].text }; yield { type: "done", data: result }; },
      },
    };
  }
}

module.exports = { OmaExecutionBridge, normalizedStatus, taskIdFromPrompt };
