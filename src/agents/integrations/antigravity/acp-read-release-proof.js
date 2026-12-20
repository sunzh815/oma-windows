"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");

const root = path.resolve(__dirname, "../../../..");
const qualification = path.join(root, "work/qualification/antigravity-acp-read");
const readback = path.join(root, "work/diagnostics/agy-acp-coding-readiness/quota-retest-qnQoAn/qualification-readback.json");
const proofSha256 = "55ad8b87462f20964e567fe7f3b486e7752fd2897bbe233cfe4dcf87b506d21a";
const runner = path.join(root, "scripts/diagnose-agy-acp-read-channel.js");
const qualifiedRunner = "64c452fe426a0a741ef135a60d1d78fbce77c815a30e400c1f02109e8802b99f";
const digest = bytes => createHash("sha256").update(bytes).digest("hex");

function verifiedJson(file, expected) {
  const bytes = fs.readFileSync(file);
  assert.equal(digest(bytes), expected, "READ_RELEASE_EVIDENCE_CHANGED");
  return JSON.parse(bytes);
}

function measureReadBinding() {
  const { binding } = require("../../../../scripts/qualify-agy-acp-read");
  const live = binding();
  for (const file of [require.resolve("../../../../scripts/qualify-agy-acp-read-boundary"), require.resolve("./acp-read-fixture")]) {
    live.components[file] = digest(fs.readFileSync(file));
  }
  return live;
}

// Keep validating historical evidence when a separately approved binding
// changes the operational runtime.
function verifyReadReleaseProof(approvedRuntimeBinding) {
  const proof = verifiedJson(readback, proofSha256);
  assert.equal(proof.qualification, "PASS");
  for (const stage of Object.values(proof.checks)) {
    const report = verifiedJson(path.join(qualification, stage.batch, "result.json"), stage.resultSha256);
    assert.equal(report.status, stage.status);
    assert.equal(report.samples.length, stage.count);
    assert.equal(report.bindingBefore, proof.binding);
    assert.equal(report.bindingAfter, proof.binding);
  }
  const live = measureReadBinding();
  const current = digest(JSON.stringify(live));
  if (approvedRuntimeBinding !== undefined) {
    assert.match(approvedRuntimeBinding, /^[a-f0-9]{64}$/);
    assert.equal(current, approvedRuntimeBinding, "READ_RELEASE_OPERATIONAL_BINDING_CHANGED");
  } else {
    assert.equal(live.runtimeVersion, proof.version);
    assert.equal(live.runtimeFingerprint, "sha256:" + proof.fingerprint);
    assert.ok(Object.hasOwn(live.components, runner));
    live.components[runner] = qualifiedRunner;
    assert.equal(digest(JSON.stringify(live)), proof.binding, "READ_RELEASE_QUALIFIED_COMPONENT_CHANGED");
  }
  return { evidenceId: proof.checks.serial.batch, proofSha256, binding: current,
    runtimeVersion: live.runtimeVersion, runtimeFingerprint: live.runtimeFingerprint };
}

module.exports = { verifyReadReleaseProof, measureReadBinding };
