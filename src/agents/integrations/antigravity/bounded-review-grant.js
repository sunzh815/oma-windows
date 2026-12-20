"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const assert = require("node:assert/strict");
const { reviewScope } = require("./acp-bounded-review-candidate");
const { readRuntimeRebind, registryPath: productionRegistry } = require("./acp-runtime-rebind");

const root = path.resolve(__dirname, "../../../..");
const digest = bytes => crypto.createHash("sha256").update(bytes).digest("hex");
const fileHash = file => digest(fs.readFileSync(file));
const readJson = file => JSON.parse(fs.readFileSync(file, "utf8"));
const identifiers = /^agy-acp-review-[0-9TZ-]+-[a-f0-9]{8}$/;
const capabilityNames = ["review", "tool_free_review"];
const routeFiles = ["src/agents/integrations/antigravity/bounded-review-grant.js",
  "src/agents/integrations/antigravity/acp-bounded-review-delivery.js",
  "src/agents/integrations/antigravity/text-route.js", "src/execution/oma-execution-bridge.js",
  "src/mcp/runtime-availability-guard.js", "src/agents/registry/capability-registry.js",
  "src/workflow/host-text-review.js", "scripts/oma-mcp-stdio.js"];

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key,canonical(value[key])]));
}
function reviewRegistryDigest(registry) {
  const {agents, profiles, ...globalPolicy} = registry;
  const agent = structuredClone(agents.antigravity);
  delete agent.runtime.boundedReviewRoute;
  return "sha256:" + digest(JSON.stringify(canonical({globalPolicy,agent,profile:profiles.reviewer_safe})));
}
function containedFile(dir, relative) {
  const file = fs.realpathSync(path.resolve(dir,relative));
  const fromRoot = path.relative(fs.realpathSync(dir),file);
  assert.ok(fromRoot && !fromRoot.startsWith("..") && !path.isAbsolute(fromRoot),"Evidence outside batch");
  return file;
}

// The grant is sourced exclusively from the Host Registry. Caller metadata
// supplies neither the evidence digest nor the code approved to consume it.
function verifiedBinding(registry, evidenceId, acceptedSha256, qualifiedFileHash = fileHash) {
  assert.match(evidenceId,identifiers);
  assert.match(acceptedSha256,/^[a-f0-9]{64}$/);
  const parent = path.join(root,"work/qualification/antigravity-acp-oma");
  const dir = containedFile(parent,evidenceId);
  const receipt = containedFile(dir,"qualification-source-snapshot/accepted-evidence.json");
  assert.equal(fileHash(receipt),acceptedSha256,"Accepted qualification receipt differs");
  const accepted = readJson(receipt);
  assert.equal(accepted.runId,evidenceId);
  assert.equal(accepted.qualification,"PASS");
  assert.equal(accepted.independent,"PASS");
  assert.deepEqual(accepted.pending,capabilityNames);
  assert.equal(accepted.reviewRegistryFingerprint,reviewRegistryDigest(registry),"Review approval or policy changed");
  assert.equal(accepted.files.length,55);
  for (const entry of accepted.files) {
    const file = containedFile(dir,entry.path);
    assert.equal(fileHash(file),entry.sha256,"Qualification evidence changed: " + entry.path);
  }
  const qualification = readJson(containedFile(dir,"qualification-result.json"));
  const independent = readJson(containedFile(dir,"independent-verification.json"));
  const proposal = readJson(containedFile(dir,"upgrade-proposal.json"));
  for (const record of [qualification, independent, proposal]) assert.equal(record.runId,evidenceId);
  assert.ok(qualification.status === "PASS" && independent.status === "PASS" && independent.records.length === 25);
  assert.ok(Object.values(independent.checks).every(check => check === true));
  assert.ok(independent.records.every(row => Object.values(row.checks).every(check => check === true)));
  assert.deepEqual(proposal.proposals.map(record => record.capability),capabilityNames);
  assert.ok(proposal.proposals.every(record => record.agentId === "antigravity" && record.scope.profile === reviewScope.profile));
  assert.deepEqual(qualification.binding.configBinding,registry.agents.antigravity.runtime.textRoute.configBinding);
  const source = readJson(containedFile(dir,"qualification-source-snapshot/manifest.json"));
  for (const row of source.files) {
    assert.equal("sha256:" + fileHash(containedFile(dir,"qualification-source-snapshot/" + row.blob)),row.sha256);
    // The Host integration is accepted separately on a real two-worker DAG.
    if (!routeFiles.includes(row.relative)) assert.equal("sha256:" + qualifiedFileHash(containedFile(root,row.relative)),row.sha256,row.relative);
  }
  return {transport:"acp",profile:reviewScope.profile,outputFormatRevision:reviewScope.outputFormatRevision,
    capabilities:[...capabilityNames],evidenceId,acceptedSha256,
    integrationBinding:Object.fromEntries(routeFiles.map(name => [name,qualifiedFileHash(containedFile(root,name))]))};
}

function createGrantResolver({registryPath, getRegistry}) {
  // A staging approval can never activate in the default Registry. Staging
  // is confined to this diagnostic's own copy and private RunStore.
  const approvedStageRoot = path.join(root,"work/diagnostics/agy-acp-bounded-review-route");
  const production = typeof registryPath === "string" && path.resolve(registryPath) === productionRegistry;
  let previousRegistry, previousRevision, previousResult;
  return function resolve() {
    const registry = getRegistry();
    if (!registry) return null;
    const rebind = production ? readRuntimeRebind() : null;
    if (previousRegistry === registry && previousRevision === rebind?.revision) return previousResult;
    previousRegistry = registry;
    previousRevision = rebind?.revision;
    previousResult = null;
    try {
      const grant = registry.agents.antigravity.runtime.boundedReviewRoute;
      if (!grant) return null;
      const decision = grant.approval;
      const staging = decision?.kind === "ISOLATED_HOST_INTEGRATION";
      if (staging) {
        const relative = path.relative(fs.realpathSync(approvedStageRoot),fs.realpathSync(registryPath));
        assert.match(relative.split(path.sep).join("/"),/^run-[a-zA-Z0-9_-]+\/registry\.json$/);
      } else {
        assert.equal(decision?.kind,"EXPLICIT_PRODUCTION_APPROVAL");
        assert.ok(typeof decision.receipt === "string" && decision.receipt.trim().length > 0);
        assert.match(decision.integrationSha256,/^[0-9a-f]{64}$/);
        assert.match(decision.integrationId,/^run-[a-zA-Z0-9_-]+$/);
        const report = containedFile(approvedStageRoot,decision.integrationId + "/acceptance.json");
        assert.equal(fileHash(report),decision.integrationSha256);
        const confirmation = readJson(report);
        assert.equal(confirmation.status,"PASS");
        assert.equal(confirmation.evidenceId,grant.evidenceId);
        assert.equal(confirmation.acceptedSha256,grant.acceptedSha256);
        assert.deepEqual(confirmation.integrationBinding,grant.integrationBinding);
        assert.ok(Object.keys(confirmation.checks).length && Object.values(confirmation.checks).every(result => result === true));
      }
      const carry = !staging && rebind?.review;
      let qualificationRegistry = registry, qualifiedFileHash = fileHash;
      if (carry) {
        qualificationRegistry = structuredClone(registry);
        qualificationRegistry.agents.antigravity.runtime.textRoute = carry.qualifiedTextRoute;
        qualifiedFileHash = file => {
          const relative = path.relative(root,file).split(path.sep).join("/");
          return Object.hasOwn(rebind.sourceHashes,relative) && Object.hasOwn(carry.qualifiedSourceHashes,relative)
            ? carry.qualifiedSourceHashes[relative] : fileHash(file);
        };
      }
      const expected = verifiedBinding(qualificationRegistry,grant.evidenceId,grant.acceptedSha256,qualifiedFileHash);
      const {approval, ...actual} = grant;
      assert.deepEqual(actual,expected);
      previousResult = grant;
    } catch { /* Invalid, stale or absent approvals are never routable. */ }
    return previousResult;
  };
}

module.exports = { createGrantResolver, verifiedBinding, capabilityNames, reviewRegistryDigest, root, fileHash };
