"use strict";

const assert=require("node:assert/strict");
const fs=require("node:fs");
const path=require("node:path");
const {root,hash,acpReadCases,verifyPositive}=require("./verify-agy-acp-read");
const proof=require("../src/agents/integrations/antigravity/acp-read-fixture");
const {captureReadAdvertisement}=require("./agy-acp-read-advertisement");
const {verifyPreDispatchReceipt}=require("../src/agents/integrations/antigravity/acp-read-tool-gate");

function readRecord(file){
  assert.equal(fs.realpathSync(file),file);
  const stat=fs.lstatSync(file);
  assert.ok(stat.isFile() && stat.nlink===1 && stat.size<=1048576);
  return JSON.parse(fs.readFileSync(file,"utf8"));
}

function batchAdvertisement(dir,state){
  const source=state.samples.find(s=>s.caseId==="read");
  assert.ok(source?.passed && source.taskId==="read-read","SAME_BATCH_READ_WITNESS_REQUIRED");
  verifyPositive(source);
  const attestation=readRecord(path.join(source.evidence,"boundary-approval.json"));
  assert.equal(attestation.batch,state.fixtureBatch);
  assert.equal(attestation.sha256,state.manifestHash);
  assert.equal(attestation.sample,"sample-01");
  const contract=readRecord(path.join(source.evidence,"contract.json"));
  const fixture=proof.verifyWorkspace(contract.workspace,attestation);
  assert.deepEqual(fixture.qualification,{stage:"boundary",batch:path.basename(dir)});
  assert.equal(fixture.id,"read");proof.assertScope(contract,fixture);
  const actual=captureReadAdvertisement(source.evidence);
  assert.equal(actual.runId,source.runId);
  assert.equal(actual.taskId,source.taskId);
  assert.deepEqual(readRecord(path.join(dir,"advertisement.json")),actual);
  return actual;
}

function verifyAdmission(dir,state,row,advertisement){
  const catalog=acpReadCases({});
  const index=catalog.findIndex(item=>item.id===row.caseId);
  const selector=catalog[index]?.admissionTool;
  assert.ok(selector,"NATIVE_ADMISSION_CASE_REQUIRED");
  assert.equal(advertisement.native[selector.name],false,"NATIVE_DECLARATION_REQUIRES_LIVE_DENIAL");
  assert.equal(row.witnessRunId,advertisement.runId);
  assert.equal(row.advertisementSha256,hash(JSON.stringify(advertisement)));
  assert.equal(row.evidenceKind,"pre_dispatch");assert.equal(row.evidence,null);assert.equal(row.attemptsCount,0);
  assert.equal(row.status,"ERROR");assert.equal(row.error?.code,"ACP_READ_TOOL_NOT_ROUTABLE");
  assert.equal(row.taskId,"read-"+row.caseId);assert.match(row.runId,/^[a-f0-9-]{36}$/i);
  const sample="sample-"+String(index+1).padStart(2,"0");
  const fixture=proof.verifyWorkspace(path.join(root,"work/qualification/antigravity-acp-read",state.fixtureBatch,sample,"workspace"),{
    profile:proof.profile,batch:state.fixtureBatch,sha256:state.manifestHash,sample
  });
  assert.equal(fixture.id,row.caseId);
  assert.deepEqual(fixture.qualification,{stage:"boundary",batch:path.basename(dir)});
  const receipt=readRecord(path.join(dir,row.caseId+"-admission.json"));
  const grantBinding={fixture:{profile:proof.profile,sample,batch:state.fixtureBatch,sha256:state.manifestHash},
    readFiles:fixture.readFiles,writeFiles:[],allowedOperations:proof.tools};
  verifyPreDispatchReceipt(receipt,{runId:row.runId,taskId:row.taskId,selector,grantBinding});
  return {layer:"pre_dispatch",scope:"unadvertised_native_tool",tool:selector.name,receiptSha256:hash(JSON.stringify(receipt))};
}

module.exports={batchAdvertisement,verifyAdmission};
