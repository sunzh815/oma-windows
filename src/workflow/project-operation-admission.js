"use strict";

const fs = require("node:fs");
const path = require("node:path");
const {createHash} = require("node:crypto");
const {isDeepStrictEqual} = require("node:util");
const {FileRunStore} = require("../plan/file-run-store");
const {assertCoordinator,assertTopLevel} = require("../gateway/external-coordinator-gateway");
const {getProjectOperations} = require("../host/project-operations");
const {prepareProjectOperations} = require("./project-operations");

const root = path.resolve(__dirname, "../..");
const storeDir = path.join(root, "work/run-store");
const releaseFile = path.join(root, "work/approvals/agy-project-operations.json");
const configFile = path.join(root,"config/project-tests.json");
const profiles = require(configFile);
const capabilities = ["command", "test_execution"];
const routeScope = "registered-windows-project-operations";
const sources = [__filename, require.resolve("../mcp/oma-mcp-server"), require.resolve("./project-operations"),
  require.resolve("./project-test"), require.resolve("../host/project-operations"), require.resolve("../host/project-node-test"),
  require.resolve("../execution/workspace-contract")];
function implementationHash() {
  const digest = createHash("sha256");
  for (const file of sources) digest.update(fs.readFileSync(file));
  return digest.digest("hex");
}
const loadedImplementation = implementationHash();

function projectOperationBinding(project) {
  const current = JSON.parse(fs.readFileSync(configFile, "utf8"));
  if (typeof project !== "string" || !Object.hasOwn(profiles,project) || !isDeepStrictEqual(current[project],profiles[project]) ||
      implementationHash() !== loadedImplementation) throw new Error("Project operation implementation or config changed; restart OMA");
  return createHash("sha256").update(JSON.stringify([loadedImplementation, project, profiles[project],
    process.platform, process.arch, process.version])).digest("hex");
}

function isProjectOperationsPlan(plan) {
  return !!plan && (Object.hasOwn(plan,"projectOperations") ||
    (Array.isArray(plan.tasks) && plan.tasks.some(t => t && Object.hasOwn(t,"projectOperationsContract"))));
}

function evidenceMatches(record, agent, project, menu, binding) {
  const result = record?.executionResult;
  const state = record?.projectOperations;
  const task = result?.tasks?.[0];
  const meta = task?.metadata;
  const identity = agent?.runtimeProbe?.identity;
  if (record?.status !== "SUCCEEDED" || record.createdBy?.callerRole !== "coordinator" ||
      result?.status !== "SUCCEEDED" || result.tasks?.length !== 1 || task?.agentId !== "antigravity" ||
      task.taskId !== "select-project-operations" || task.status !== "SUCCESS" ||
      !identity || identity.bindingStatus !== "VALID" || identity.platform !== "win32" ||
      !identity.runtimeFingerprint || !identity.runtimeVersion || !/^sha256:[a-f0-9]{64}$/.test(meta?.runtimeFingerprint) ||
      !meta.runtimeVersion || meta.transport !== "acp" || meta.attemptsCount !== 1 ||
      !meta.lifecycle?.trustedTerminalResult || !meta.settled || meta.authEvidenceCount !== 0 || meta.toolFree?.passed !== true ||
      !meta.processTree?.complete || meta.processTree.residualCount !== 0 || state?.project !== project || state.binding !== binding ||
      typeof binding !== "string" || !/^[a-f0-9]{64}$/.test(binding) ||
      state.requester !== "antigravity" || state.executor !== "oma_host" || state.transport !== "acp" ||
      state.status !== "SUCCEEDED" || state.requestStatus !== "SUCCEEDED" || state.stage !== "FINISHED" ||
      state.receipts?.length !== 2 || state.choices?.length !== 2 ||
      !isDeepStrictEqual(state.operations,capabilities)) return false;
  let reply;
  try { reply = JSON.parse(task.output); } catch { return false; }
  if (!isDeepStrictEqual(reply, {choices:state.choices})) return false;
  return capabilities.every((kind,index) => {
    const {id,kind:chosenKind} = state.choices[index] || {};
    const receipt = state.receipts[index];
    const options = kind === "command" ? menu.commands : menu.tests;
    if (chosenKind !== kind || !options.some(o => o.id === id) || receipt?.kind !== kind || receipt.id !== id ||
        receipt.project !== project || receipt.executor !== "oma_host" || receipt.platform !== "win32" ||
        receipt.status !== "PASS" || receipt.exitCode !== 0 || receipt.cleanupComplete !== true) return false;
    return kind === "command" || (Number.isSafeInteger(receipt.tests) && receipt.tests > 0 && receipt.passed === receipt.tests &&
      receipt.failed === 0 && isDeepStrictEqual(receipt.inputHashes,profiles[project].files));
  });
}

function releasedRoute(gateway, inventory) {
  const store = gateway.planHost?.runStore;
  const agent = inventory?.agents?.find(a => a.agentId === "antigravity");
  if (process.platform !== "win32" || !process.allowedNodeEnvironmentFlags.has("--permission") ||
      !process.allowedNodeEnvironmentFlags.has("--test-isolation") || !(store instanceof FileRunStore) ||
      store.dir !== storeDir || inventory.dispatchMode !== "BRIDGE_DIRECT" || !agent?.runtimeAvailable ||
      !agent.transportHealth?.acp?.available || !agent.textRoute?.available || agent.textRoute.transport !== "acp" ||
      !["structured_response","oma_task_execution"].every(cap => agent.dispatchableCapabilities?.includes(cap))) return null;
  try {
    const release = JSON.parse(fs.readFileSync(releaseFile,"utf8"));
    if (release.version !== 1 || release.scope !== routeScope || release.approval !== "user-approved-project-allowlist" ||
        !isDeepStrictEqual(release.capabilities,capabilities) || !/^[a-f0-9-]{36}$/.test(release.runId) ||
        release.binding !== projectOperationBinding(release.project)) return null;
    const menu = getProjectOperations(release.project);
    const record = store.getRun(release.runId);
    if (!evidenceMatches(record,agent,release.project,menu,release.binding)) return null;
    return {project:release.project, evidenceRunId:release.runId, binding:release.binding, menu};
  } catch { return null; }
}

function scopeFor(route,capability) {
  return {contract:"projectOperationsContract", scope:routeScope, source:"OMA_PROJECT_ALLOWLIST", requester:"antigravity",
    executor:"oma_host", transport:"acp", arbitraryShell:false, project:route.project, evidenceRunId:route.evidenceRunId,
    operations:capability === "command" ? route.menu.commands : route.menu.tests};
}

function withProjectOperationScopes(inventory, gateway) {
  const route = releasedRoute(gateway,inventory);
  if (!route) return inventory;
  return {...inventory,agents:inventory.agents.map(agent => agent.agentId !== "antigravity" ? agent : {...agent,
    dispatchableCapabilities:[...new Set([...agent.dispatchableCapabilities, ...capabilities])],
    contractScopes:{...agent.contractScopes, ...Object.fromEntries(capabilities.map(cap => [cap,scopeFor(route,cap)]))}})};
}

async function admitProjectOperations(gateway, caller, input) {
  assertCoordinator(gateway.caller(caller));
  assertTopLevel(caller);
  const prepared = prepareProjectOperations(input);
  const inventory = await gateway.getCapabilities(caller);
  function authorizeOperation() {
    const route = releasedRoute(gateway,inventory);
    if (!route || prepared.project !== route.project) throw Object.assign(new Error("Project operation scope is unavailable"), {
      code:"PROJECT_OPERATION_SCOPE_UNAVAILABLE"});
    return route;
  }
  const route = authorizeOperation();
  return {prepared, route, authorizeOperation};
}

module.exports = {projectOperationBinding, isProjectOperationsPlan, withProjectOperationScopes, admitProjectOperations, evidenceMatches};
