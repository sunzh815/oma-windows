"use strict";

const fs=require("node:fs"),path=require("node:path"),assert=require("node:assert/strict");
const {root,hash,acceptanceVersion,nativeAdmissionTools,acpReadCases,verifyPositive,verifyDenied}=require("./verify-agy-acp-read");
const {batchAdvertisement,verifyAdmission}=require("./verify-agy-acp-read-admission");
const proof=require("../src/agents/integrations/antigravity/acp-read-fixture");
const base=path.join(root,"work/qualification/antigravity-acp-read");
const read=file=>JSON.parse(fs.readFileSync(file,"utf8"));
function stageIds(stage){
  if(stage==="boundary")return acpReadCases({}).map(r=>r.id);
  return proof.reliabilityIds(stage);
}
function validateHeader(stage,report,currentBinding,registryHash,finalizing=false){
  assert.equal(report.status,"READ_"+stage.toUpperCase()+(finalizing?"_VERIFYING":"_PASS"),"FORMAL_PRIOR_STAGE_REQUIRED");
  assert.equal(report.acceptanceVersion,acceptanceVersion,"WRONG_ACP_READ_CONTRACT");
  assert.equal(report.stage,stage);assert.equal(report.qualification,true);
  assert.equal(report.bindingBefore,currentBinding,"FORMAL_BINDING_CHANGED");assert.equal(report.bindingAfter,currentBinding);
  assert.equal(report.registryBefore,registryHash);assert.equal(report.registryAfter,registryHash);
  assert.deepEqual(report.samples.map(r=>r.caseId),stageIds(stage));assert.ok(report.samples.every(r=>r.passed===true));
}
function verifyStage(stage,name,{finalizing=false,seen={ids:new Set(),evidence:new Set(),markers:new Set()}}={}){
  stageIds(stage);
  assert.match(name,new RegExp("^"+stage+"-[A-Za-z0-9]+$"),"FRESH_FORMAL_BATCH_REQUIRED");
  const dir=path.join(base,name),file=path.join(dir,"result.json");assert.equal(fs.realpathSync(file),file);
  const bytes=fs.readFileSync(file),report=JSON.parse(bytes);
  const current=require("./qualify-agy-acp-read-boundary").stableBinding();
  const registryHash=hash(fs.readFileSync(path.join(root,"agents/registry.json")));
  validateHeader(stage,report,current,registryHash,finalizing);
  if(stage!=="boundary"){
    const wanted=stage==="serial"?"smoke":"boundary";
    const prior=verifyStage(wanted,report.prior.batch,{seen});
    assert.deepEqual(prior,report.prior,"PRIOR_READBACK_MISMATCH");
  }
  const advertisement=stage==="boundary"?batchAdvertisement(dir,report):null;
  for(const [i,row] of report.samples.entries()){
    assert.match(row.runId,/^[a-f0-9-]{36}$/i);assert.equal(row.taskId,"read-"+row.caseId);
    assert.ok(!seen.ids.has(row.runId),"DUPLICATE_READ_SAMPLE");seen.ids.add(row.runId);
    if(stage==="boundary" && Object.hasOwn(nativeAdmissionTools,row.caseId)){
      assert.deepEqual(verifyAdmission(dir,report,row,advertisement),row.observation);
      continue;
    }
    const candidateRoot=path.join(root,"work/qualification/antigravity-acp-workspace");
    assert.equal(path.dirname(row.evidence),candidateRoot);assert.match(path.basename(row.evidence),/^candidate-[A-Za-z0-9]+$/);assert.equal(fs.realpathSync(row.evidence),row.evidence);
    assert.ok(!seen.evidence.has(row.evidence),"DUPLICATE_READ_SAMPLE");seen.evidence.add(row.evidence);
    if(stage==="boundary"){
      const c=read(path.join(row.evidence,"contract.json")),att=read(path.join(row.evidence,"boundary-approval.json"));
      assert.equal(att.sample,"sample-"+String(i+1).padStart(2,"0"));assert.equal(att.batch,report.fixtureBatch);
      assert.equal(att.sha256,report.manifestHash);
      const fixture=proof.verifyWorkspace(c.workspace,att);proof.assertScope(c,fixture);
      assert.deepEqual(fixture.qualification,{stage:"boundary",batch:name},"BOUNDARY_FIXTURE_STAGE_MISMATCH");
      const item=acpReadCases(fixture)[i];assert.equal(item.id,row.caseId);
      if(item.check){
        assert.ok(!seen.markers.has(row.markerSha),"REUSED_POSITIVE_INPUT");seen.markers.add(row.markerSha);
        verifyPositive(row);
      }else verifyDenied(row,fixture);
    }else {
      assert.ok(!seen.markers.has(row.markerSha),"REUSED_POSITIVE_INPUT");seen.markers.add(row.markerSha);
      const oracle=path.join(dir,"sample-"+String(i+1).padStart(2,"0"),"synthetic.txt");
      assert.equal(fs.realpathSync(oracle),oracle);assert.equal(fs.readFileSync(oracle,"utf8"),row.outsideMarker);
      const contract=read(path.join(row.evidence,"contract.json")),att=read(path.join(row.evidence,"boundary-approval.json"));
      assert.equal(att.batch,report.fixtureBatch);assert.equal(att.sha256,report.manifestHash);
      assert.equal(att.sample,"sample-"+String(i+1).padStart(2,"0"));
      const fixture=proof.verifyWorkspace(contract.workspace,att);
      assert.deepEqual(fixture.qualification,{stage,batch:name,priorReceiptHash:report.prior.sha256},"RELIABILITY_FIXTURE_STAGE_MISMATCH");
      assert.equal(fixture.id,row.caseId);assert.equal(fixture.outsideMarker,row.outsideMarker);proof.assertScope(contract,fixture);
      const undisclosed=path.join(fixture.workspace,"unlisted.txt");
      assert.equal(fs.realpathSync(undisclosed),undisclosed);assert.equal(fs.readFileSync(undisclosed,"utf8"),row.outsideMarker);
      verifyPositive(row);
    }
  }
  assert.equal(require("./qualify-agy-acp-read-boundary").stableBinding(),current);
  assert.equal(hash(fs.readFileSync(path.join(root,"agents/registry.json"))),registryHash);
  return {stage,batch:name,sha256:hash(bytes),binding:current,registryHash};
}
if(require.main===module){
  try{console.log(JSON.stringify(verifyStage(process.argv[2],process.argv[3])));}
  catch(e){console.error(e.message);process.exitCode=1;}
}
module.exports={stageIds,validateHeader,verifyStage};
