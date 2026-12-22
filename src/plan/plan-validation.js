"use strict";

const { assertKnownCapability } = require("../agents/capability/catalog.js");
const {
  evaluateAgentEligibility,
  validateReviewerAssignment,
  validateTaskRequirements,
} = require("../agents/capability/eligibility.js");
const {select:selectCodexModel}=require('./codex-text-policy');
const {classify,select:selectTextModel} = require('./agy-text-policy');
const { normalizePlan, schemaErrors } = require("./plan-schema.js");

const {memoryOf}=require('../mcp/project-memory');
const {teamOf,priorParticipant,exclude,checkParticipants}=require('./team-plan');
const {resources}=require('./resources');
const {eligible:isTextTask}=require('./agy-text-policy');
const {deliveryOptions}=require('./delivery-policy');
const {chooseWorker}=require('./routing-history');

function clone(value) { return JSON.parse(JSON.stringify(value)); }

function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const nested of Object.values(value)) deepFreeze(nested);
  }
  return value;
}

function error(code, message, details = {}) { return { code, message, ...details }; }

function dependencyErrors(tasks) {
  const errors = [];
  const ids = new Set();
  for (const task of tasks) {
    if (ids.has(task.taskId)) errors.push(error("DUPLICATE_TASK_ID", `Duplicate taskId: ${task.taskId}`, { taskId: task.taskId }));
    ids.add(task.taskId);
  }
  for (const task of tasks) {
    for (const dependency of task.dependsOn) {
      if (!ids.has(dependency)) errors.push(error("UNKNOWN_DEPENDENCY", `Unknown dependency: ${dependency}`, { taskId: task.taskId, dependency }));
    }
    if (task.role === "reviewer" && !ids.has(task.reviewsTaskId)) errors.push(error("UNKNOWN_REVIEW_TARGET", `Unknown reviewed task: ${task.reviewsTaskId}`, { taskId: task.taskId, reviewsTaskId: task.reviewsTaskId }));
    if (task.role === "reviewer" && task.reviewsTaskId && !task.dependsOn.includes(task.reviewsTaskId)) errors.push(error("REVIEW_DEPENDENCY_REQUIRED", "Reviewer task must depend on its reviewed task", { taskId: task.taskId, reviewsTaskId: task.reviewsTaskId }));
  }

  const adjacency = new Map(tasks.map((task) => [task.taskId, task.dependsOn]));
  const visiting = new Set();
  const visited = new Set();
  function visit(taskId, chain) {
    if (visiting.has(taskId)) {
      errors.push(error("DEPENDENCY_CYCLE", "Plan contains a dependency cycle", { taskId, cycle: [...chain, taskId] }));
      return;
    }
    if (visited.has(taskId) || !adjacency.has(taskId)) return;
    visiting.add(taskId);
    for (const dependency of adjacency.get(taskId)) visit(dependency, [...chain, taskId]);
    visiting.delete(taskId);
    visited.add(taskId);
  }
  for (const task of tasks) visit(task.taskId, []);
  return errors;
}

function taskPolicyErrors(registry, task) {
  const errors = [];
  try { validateTaskRequirements(task); } catch (cause) { errors.push(error("INVALID_TASK_REQUIREMENTS", cause.message, { taskId: task.taskId })); }
  for (const capability of task.requires) {
    try { assertKnownCapability(capability); } catch (cause) { errors.push(error("UNSUPPORTED_CAPABILITY", cause.message, { taskId: task.taskId, capability })); }
  }
  if (task.requires.includes("tool_free_review") && (task.role !== "reviewer" || task.executionProfile !== "reviewer_safe")) errors.push(error("TOOL_FREE_REVIEW_SCOPE_REQUIRED", "tool_free_review requires the reviewer role and reviewer_safe profile", { taskId: task.taskId }));
  if (task.executionProfile === "reviewer_safe" && !task.requires.includes("tool_free_review")) errors.push(error("TOOL_FREE_REVIEW_CAPABILITY_REQUIRED", "reviewer_safe requires tool_free_review", { taskId: task.taskId }));
  if (task.executionProfile && !registry.profiles[task.executionProfile]) errors.push(error("INVALID_EXECUTION_PROFILE", `Unknown execution profile: ${task.executionProfile}`, { taskId: task.taskId, executionProfile: task.executionProfile }));
  return errors;
}

function allEligibilityEvidence(registry, task, dispatchPolicy) {
  return Object.values(registry.agents).map((agent) => {
    try { return dispatchPolicy ? dispatchPolicy.evaluate(agent, task) : evaluateAgentEligibility(agent, task, registry); }
    catch (cause) { return { agentId: agent.id, eligible: false, missing: [`validation:${cause.message}`], priority: agent.priority }; }
  }).sort((a, b) => b.priority - a.priority || a.agentId.localeCompare(b.agentId));
}

function resolveTask(registry, task, dispatchPolicy, reviewedOwner, used, assignedReviewer) {
  const evidence = allEligibilityEvidence(registry, task, dispatchPolicy);
  const eligible = evidence.filter(candidate => candidate.eligible);
  if (task.preferredAgent) {
    const agent = registry.agents[task.preferredAgent];
    if (!agent) return { error: error("UNKNOWN_AGENT", `Unknown preferred agent: ${task.preferredAgent}`, { taskId: task.taskId, agentId: task.preferredAgent }), evidence };
    const result = evidence.find((candidate) => candidate.agentId === task.preferredAgent);
    if (!result.eligible) return { error: error("PREFERRED_AGENT_INELIGIBLE", `Preferred agent ${task.preferredAgent} is not eligible`, { taskId: task.taskId, agentId: task.preferredAgent, missingCapabilities: result.missing, eligibilityEvidence: result }), evidence };
    return { selection: result, evidence, eligible };
  }
  const adaptive=resources.getStore()&&(isTextTask(task)||task.executionProfile==='reviewer_safe');
  if((adaptive||used && task.role!=='reviewer') && eligible.length){
    const candidates=eligible.filter(c=>c.agentId!==assignedReviewer&&c.agentId!==reviewedOwner);
    if(!candidates.length)return {error:error('NO_INDEPENDENT_OWNER','No eligible worker distinct from the specified reviewer',{taskId:task.taskId})};
    const route=chooseWorker(candidates,task,dispatchPolicy,used||new Map());
    if(!route)return {error:error('NO_AVAILABLE_WORKER','No eligible route with available resources',{taskId:task.taskId})};
    return {...route,evidence,eligible};
  }
  const selection = eligible.find(candidate => candidate.agentId !== reviewedOwner);
  if (!selection) return { error: error("NO_ELIGIBLE_AGENT", "No eligible worker for this role, operation scope, profile and assignment", { taskId: task.taskId, eligibilityEvidence: evidence }), evidence };
  return { selection, evidence, eligible };
}

function resolvedAssignment(task, selection, evidence, eligible) {
  const resolvedAgent = selection.agentId;
  return {
    taskId: task.taskId,
    role: task.role,
    requestedAgent: task.preferredAgent,
    resolvedAgent,
    ...(task.role === "reviewer" ? { resolvedReviewer: resolvedAgent, reviewsTaskId: task.reviewsTaskId } : { resolvedOwner: resolvedAgent }),
    eligibilityEvidence: { selected: clone(selection), eligibleCandidates: clone(eligible) },
    candidateEvidence: clone(evidence),
  };
}

function validatePlan(registry, plan, dispatchPolicy = null) {
  const errors = schemaErrors(plan);
  if (errors.length > 0) return { valid: false, errors, resolvedAssignments: [] };
  let delivery;
  try {delivery=deliveryOptions(plan,dispatchPolicy);}
  catch(cause){return {valid:false,errors:[error(cause.code||'INVALID_DELIVERY',cause.message,{taskId:cause.taskId})],resolvedAssignments:[]};}
  const used=delivery?new Map():null;
  const normalizedPlan = normalizePlan(plan);
  const rawById = new Map(plan.tasks.map(t => [t.taskId, t]));
  errors.push(...dependencyErrors(normalizedPlan.tasks));
  for (const task of normalizedPlan.tasks) errors.push(...taskPolicyErrors(registry, task));
  if (errors.length > 0) return { valid: false, errors, resolvedAssignments: [] };

  const assignmentsByTask = new Map();
  const owners = normalizedPlan.tasks.filter(task => task.role !== "reviewer");
  const reviewers = normalizedPlan.tasks.filter(task => task.role === "reviewer");
  for (const task of [...owners, ...reviewers]) {
    const reviewedOwner = assignmentsByTask.get(task.reviewsTaskId)?.resolvedOwner;
    const reviewerAgent=(delivery||resources.getStore()) && reviewers.find(review=>review.reviewsTaskId===task.taskId)?.preferredAgent;
    const resolution = resolveTask(registry, task, dispatchPolicy, reviewedOwner,used,reviewerAgent);
    if (resolution.error) errors.push(resolution.error);
    else {
      const assignment=resolvedAssignment(task, resolution.selection, resolution.evidence, resolution.eligible);
      if(resolution.routing)assignment.routing=resolution.routing;
      if(used && task.role!=='reviewer'){
        const id=assignment.resolvedAgent;
        used.set(id,(used.get(id)||0)+1);
        assignment.routing=resolution.routing||{kind:classify(task).kind,source:'manual'};
      }
      try {
        let raw=rawById.get(task.taskId);
        // Keep an automatic participant on the same model across turns. Effort can still vary.
        const previous=priorParticipant(plan,raw,assignmentsByTask);
        const prior=previous?.codex||previous?.agy;
        const continued=prior?.model&&(!raw.model||raw.model==='auto');
        if(continued)raw={...raw,model:prior.model};
        const skip=exclude(plan,raw,assignmentsByTask);
        if (assignment.resolvedAgent==='codex') {
          const selected=selectCodexModel(raw,dispatchPolicy?.automaticCodexText,undefined,skip);
          if (selected) assignment.codex=selected;
        } else {
          const selected=selectTextModel(raw,assignment.resolvedAgent,dispatchPolicy?.automaticAgyText,undefined,skip);
          if (selected) assignment.agy=selected;
        }
        const selected=assignment.agy||assignment.codex;
        if(continued&&selected)selected.modelSource=prior.modelSource;
      } catch (cause) {
        errors.push(error(cause.code || 'INVALID_MODEL_SELECTION',cause.message,{taskId:task.taskId}));
      }
      assignmentsByTask.set(task.taskId,assignment);
    }
  }
  const assignments = normalizedPlan.tasks.map(task => assignmentsByTask.get(task.taskId)).filter(Boolean);
  for (const task of reviewers) {
    const reviewer = assignmentsByTask.get(task.taskId);
    const reviewed = assignmentsByTask.get(task.reviewsTaskId);
    if (!reviewer || !reviewed) continue;
    if (!reviewed.resolvedOwner) {
      errors.push(error("INVALID_REVIEW_TARGET", "Independent review requires an owner task", { taskId: task.taskId, reviewsTaskId: task.reviewsTaskId }));
      continue;
    }
    const outcome = validateReviewerAssignment({ ownerAgentId: reviewed.resolvedOwner, reviewerAgentId: reviewer.resolvedReviewer });
    if (!outcome.valid) errors.push(error(outcome.reason, "Reviewer must not equal the original owner", { taskId: task.taskId, reviewsTaskId: task.reviewsTaskId, ownerAgentId: reviewed.resolvedOwner, reviewerAgentId: reviewer.resolvedReviewer }));
  }
  if (errors.length > 0) return { valid: false, errors, resolvedAssignments: assignments };

  try{checkParticipants(plan,assignments);}catch(cause){
    return {valid:false,errors:[error(cause.code,cause.message)],resolvedAssignments:assignments};
  }
  const resolvedPlan = deepFreeze({
    ...(memoryOf(plan)?{memory:memoryOf(plan)}:{}),
    ...(teamOf(plan)?{team:teamOf(plan)}:{}),
    planId: normalizedPlan.planId,
    goal: normalizedPlan.goal,
    ...(delivery?{delivery}:{}),
    tasks: normalizedPlan.tasks.map((task) => ({ ...task, resolvedAssignment: assignmentsByTask.get(task.taskId) })),
  });
  return { valid: true, errors: [], resolvedAssignments: assignments, resolvedPlan };
}

module.exports = { clone, deepFreeze, validatePlan };
