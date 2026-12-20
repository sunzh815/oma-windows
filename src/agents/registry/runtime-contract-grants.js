"use strict";
const { matchingSessionGrant } = require("../../execution/session-contract");
const {matchesAnalysisScope} = require("../../execution/analysis-contract");
const {createHash} = require("node:crypto");
function analysisBaseFingerprint(record) {
  const {analysisGrant,...base}=record;
  const canonical=value=>Array.isArray(value)?value.map(canonical):value && typeof value==="object"?
    Object.fromEntries(Object.keys(value).sort().map(k=>[k,canonical(value[k])])):value;
  return createHash("sha256").update(JSON.stringify(canonical(base))).digest("hex");
}

// The on-disk base is the grant that every client, including earlier releases,
// can exercise. Materialize a scoped grant only for a Host that enforces it.
function registryForRuntimeContracts(registry, runtimes, host = {}) {
  if (!runtimes) return registry;
  let agents = registry.agents;
  for (const agent of Object.values(registry.agents)) {
    const capabilities = { ...agent.capabilities };
    let changed = false;
    const session = capabilities.persistent_session?.sessionGrant;
    if (capabilities.persistent_session?.status === "NOT_VERIFIED" && session?.status === "VERIFIED"
        && matchingSessionGrant(session.scope) && session.scope.platform === process.platform
        && ["structured_response", "timeout", "cancel", "process_cleanup", "oma_task_execution"].every(cap => capabilities[cap]?.status === "VERIFIED")
        && host.supportsSessionPreparation === true && runtimes.resolve(agent.id)?.adapter.supportsSessionContract === true) {
      capabilities.persistent_session = session; changed = true;
    }
    const analysis=capabilities.repo_analysis;
    if (["EXPERIMENTAL","NOT_VERIFIED"].includes(analysis?.status) && analysis.analysisGrant?.status==="VERIFIED" &&
        process.platform==="win32" && matchesAnalysisScope(analysis.analysisGrant.scope) && capabilities.filesystem_read?.status==="VERIFIED" &&
        capabilities.structured_response?.status==="VERIFIED" && capabilities.reasoning?.status==="VERIFIED" &&
        host?.supportsAnalysisPreparation===true && runtimes.resolve(agent.id)?.adapter?.supportsAnalysisContract===true &&
        (!analysis.analysisGrant.baseRecordSha256 || analysis.analysisGrant.baseRecordSha256===analysisBaseFingerprint(analysis)) &&
        (!host.acceptsAnalysisGrant || host.acceptsAnalysisGrant(analysis.analysisGrant))) {
      capabilities.repo_analysis=analysis.analysisGrant; changed=true;
    }
    for (const name of ["test_execution", "tool_free_review"]) {
      const base = capabilities[name], grant = base?.contractGrant;
      if (!grant || base.status !== "NOT_VERIFIED" || grant.status !== "VERIFIED") continue;
      const scope = grant.scope, adapter = runtimes.resolve(agent.id)?.adapter;
      if (name === "test_execution") {
        if (scope?.contract !== "testContract" || scope.platform !== process.platform || scope.platform !== "win32"
          || scope.filesystem !== "read-only" || scope.runner !== "node --test" || !Array.isArray(scope.requires)
          || scope.requires.length !== 2 || !scope.requires.includes("command") || !scope.requires.includes("filesystem_read")
          || !scope.requires.every(cap => capabilities[cap]?.status === "VERIFIED") || adapter?.supportsTestContract !== true) continue;
      } else if (scope?.contract !== "reviewPackage" || scope.profile !== "reviewer_safe" || scope.tools !== "none"
        || scope.filesystem !== "read-only" || scope.maxPackageBytes !== 32768 || capabilities.review?.status !== "VERIFIED"
        || host?.supportsBoundedReviewPreparation !== true || adapter?.supportsBoundedReview !== true) continue;
      capabilities[name] = grant;
      changed = true;
    }
    if (!changed) continue;
    if (agents === registry.agents) agents = { ...agents };
    agents[agent.id] = { ...agent, capabilities };
  }
  if(agents===registry.agents)return registry;
  const view={...registry,agents};
  // Previously deployed writers serialize the complete Registry. Only the
  // canonical raw grants are safe to put back on disk for older readers.
  Object.defineProperty(view,"toJSON",{value:()=>typeof registry.toJSON==="function"?registry.toJSON():registry});
  return view;
}

module.exports = { registryForRuntimeContracts, analysisBaseFingerprint };
