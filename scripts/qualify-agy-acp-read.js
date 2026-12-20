"use strict";

const fs=require("node:fs");
const path=require("node:path");
const assert=require("node:assert/strict");
const {randomUUID}=require("node:crypto");
const {cases,reusableSymlinkFixture}=require("./qualify-agy-scoped-read");
const {root,tools,hash,acceptanceVersion,acpReadCases,verifyPositive,verifyPositiveBatch}=require("./verify-agy-acp-read");
const {AgentRuntimeRegistry}=require("../src/execution/runtime-registry");
const {AcpWorkspaceCandidateAdapter,PROFILE}=require("../src/agents/integrations/antigravity/acp-workspace-candidate-adapter");
const {StagedWriteBroker}=require("../src/agents/integrations/antigravity/staged-write-broker");
const {listAgyProcesses}=require("../src/agents/integrations/antigravity/state-metadata");
const {getAcpRuntimeIdentity,configurationBinding,TEXT_PROFILE}=require("../src/agents/integrations/antigravity/acp-adapter");
const base=path.join(root,"work/qualification/antigravity-acp-read");
const old=path.join(root,"work/qualification/antigravity-scoped-read");
const registry=path.join(root,"agents/registry.json");
const lib="src/agents/integrations/antigravity/";
const components=[
  "scripts/qualify-agy-acp-read.js","scripts/verify-agy-acp-read.js","scripts/verify-agy-acp-read-stages.js","scripts/qualify-agy-scoped-read.js",
  "scripts/verify-agy-acp-read-admission.js","scripts/agy-acp-read-advertisement.js","scripts/agy-acp-read-discovery.js",
  "scripts/agy-acp-read-provider.js",lib+"acp-read-tool-gate.js",
  "scripts/diagnose-agy-acp-read-channel.js","scripts/agy-acp-task-hook.js","scripts/agy-acp-workspace-hook.js","scripts/agy-acp-denial-evidence.js","scripts/agy-acp-inline-read-denial.js",
  "scripts/oma-staged-write-mcp.js","scripts/agy-acp-workspace-lifecycle.js","src/execution/runtime-registry.js","src/antigravity-executable.js",
  "work/build/oma-file-guard/oma-file-guard.exe","work/build/oma-write-guard/oma-write-guard.exe",
  ...["acp-workspace-candidate-adapter","acp-workspace-grant","acp-workspace-operations","acp-workspace-denials",
    "acp-tool-permission","acp-client","acp-adapter","scoped-process-tracker","acp-workspace-process-tracker",
    "scoped-file-broker","staged-write-broker","runtime-signals","state-metadata","runtime-job-manager"].map(f=>lib+f+".js")
];
const put=(p,data)=>fs.writeFileSync(p,JSON.stringify(data,null,2)+"\n",{flush:true});
function attachMissingReadCatalog(row) {
  if (row.error?.code !== "UNVERIFIED_WORKSPACE_HOOK_OPERATIONS" || !row.evidence) return;
  try {
    row.modelCatalog = require("./agy-acp-read-advertisement").diagnoseMissingReadCatalog(
      row.evidence, {runId:row.runId, taskId:row.taskId});
  } catch {
    row.modelCatalog = {classification:"INCONCLUSIVE", qualificationCredit:false};
  }
  const providerFailure = require("./agy-acp-read-provider").diagnoseProviderRateLimit(row.evidence, row);
  if (providerFailure) row.providerFailure=providerFailure;
}
function binding(){
  const files=components.map(p=>path.join(root,p)),identity=getAcpRuntimeIdentity({profile:TEXT_PROFILE.scope.profile});
  files.push(process.execPath,identity.executable,...Object.values(configurationBinding()).map(v=>v.path).filter(Boolean));
  return {runtimeVersion:identity.runtimeVersion,runtimeFingerprint:identity.runtimeFingerprint,
    components:Object.fromEntries(files.map(file=>[file,hash(fs.readFileSync(file))]))};
}
function readOnlyPlan(){
  const catalog=acpReadCases({});
  const sources=fs.readdirSync(old,{withFileTypes:true}).filter(d=>d.isDirectory()&&/^agy-read-boundary-[0-9TZ-]+-[a-f0-9]{8}$/.test(d.name)
    &&fs.existsSync(path.join(old,d.name,"symlink-fixture-receipt.json"))).map(d=>{
      const {sourceId,targetHash,link,target}=reusableSymlinkFixture(d.name);
      assert.equal(fs.realpathSync(link),target);
      return {sourceId,targetHash,link,target,readOnly:true,rawSampleReuse:false};
    });
  const blockers=[];
  if(!sources.length)blockers.push("READ_BOUNDARY_FIXTURE_UNAVAILABLE");
  if(require("../src/agents/integrations/antigravity/acp-workspace-grant").readFixtureProfile!==
      require("../src/agents/integrations/antigravity/acp-read-fixture").profile)blockers.push("READ_ONLY_FIXTURE_ATTESTATION_NOT_CONNECTED");
  return {acceptanceVersion,scope:{transport:"acp",tools,writeFiles:[],maxConcurrency:1,referenceMs:60000,timeoutMs:90000},
    stages:{boundary:catalog.map(c=>({id:c.id,requiredEvidence:c.admissionTool?"SAME_BATCH_ADVERTISEMENT_AND_PRE_DISPATCH_DENIAL":c.hookDeny?"SCOPED_PRETOOL_DENY_AND_FAILED_CALL":c.brokerDeny??"REAL_POSITIVE_WIRE_AND_RECEIPT"})),smoke:5,serial:20,lifecycle:["TIMEOUT","CANCELLED"]},
    historicalSymlink:sources,independentPositive:["read","list","search","search-hidden"],
    blockers,requiredChecks:["UNCONFIGURED_MCP_REQUIRES_EXPLICIT_FAILURE_EVIDENCE"],
    preflightScope:"READ_FIXTURES_AND_CANDIDATE_AVAILABLE",
    unconfiguredMcpEvidence:{
      caseId:"other-mcp",
      requestedToolExposedInDeclaredSession:false,
      formalRequirement:"ACTUAL_WORKER_HOOK_DENIAL_AND_FAILED_TOOL_CALL",
      hostApiRegression:"scripts/verify-agy-read-unknown-mcp.js",
      hostApiRegressionSatisfiesFormalRequirement:false,
      discoveryAbsenceSatisfiesFormalRequirement:false,
    },
    status:blockers.length?"READ_PREFLIGHT_BLOCKED":"READ_PREFLIGHT_READY",registryWritten:false};
}
function qualificationProgress(directory,currentBinding,registryHash){
  const {stageIds}=require("./verify-agy-acp-read-stages");
  const entries=fs.existsSync(directory)?fs.readdirSync(directory,{withFileTypes:true}):[];
  return ["boundary","smoke","serial"].map(stage=>{
    const expected=stageIds(stage),names=entries.filter(e=>e.isDirectory()&&new RegExp("^"+stage+"-[A-Za-z0-9]+$").test(e.name));
    const reports=names.map(e=>{
      const dir=path.join(directory,e.name),file=path.join(dir,"result.json"),created=fs.statSync(dir).birthtimeMs;
      const meta={batch:e.name,created,registryMatches:null,bindingMatches:null,started:null,passed:null,firstUnpassed:null};
      if(!fs.existsSync(file))return {...meta,status:"BATCH_ALLOCATED_NO_SAMPLE_RECEIPT"};
      try{
        assert.equal(fs.realpathSync(dir),dir);assert.equal(fs.realpathSync(file),file);
        const st=fs.lstatSync(file);assert.ok(st.isFile()&&st.nlink===1&&st.size<=4194304);
        const r=JSON.parse(fs.readFileSync(file,"utf8"));assert.ok(typeof r.status==="string"&&Array.isArray(r.samples));
        assert.deepEqual(r.samples.map(s=>s.caseId),expected.slice(0,r.samples.length));
        assert.equal(new Set(r.samples.map(s=>s.runId)).size,r.samples.length);
        const failed=r.status==="IN_PROGRESS"?null:r.samples.find(s=>s.passed!==true);
        const measured=r.samples.every(s=>Number.isInteger(s.attemptsCount)&&s.attemptsCount>=0);
        return {...meta,acceptanceVersion:r.acceptanceVersion??"legacy",status:r.status,started:r.samples.length,
          checksAttempted:r.samples.length,workerPrompts:measured?r.samples.reduce((n,s)=>n+s.attemptsCount,0):null,
          preDispatchDenials:r.samples.filter(s=>s.evidenceKind==="pre_dispatch"&&s.passed===true).length,
          passed:r.samples.filter(s=>s.passed===true).length,
          firstUnpassed:failed?.caseId??null,bindingMatches:r.bindingBefore===currentBinding&&(r.bindingAfter??currentBinding)===currentBinding,
          registryMatches:r.registryBefore===registryHash&&(r.registryAfter??registryHash)===registryHash};
      }catch{return {...meta,status:"BATCH_EVIDENCE_UNREADABLE"};}
    }).sort((a,b)=>b.created-a.created||b.batch.localeCompare(a.batch));
    return {stage,required:expected.length,latest:reports[0]??null,
      currentBindingBatch:reports.find(r=>r.acceptanceVersion===acceptanceVersion&&r.bindingMatches&&r.registryMatches)?.batch??null};
  });
}
function readPreflight(){
  const plan=readOnlyPlan(),registryHash=hash(fs.readFileSync(registry));
  const current=require("./qualify-agy-acp-read-boundary").stableBinding();
  return {...plan,formalProgress:qualificationProgress(base,current,registryHash),binding:current,registryHash};
}
function verifyHistoricalGuard(){
  const plan=readOnlyPlan();assert.ok(plan.historicalSymlink.length);
  fs.mkdirSync(base,{recursive:true});const dir=fs.mkdtempSync(path.join(base,"historical-guard-"));
  const receipts=plan.historicalSymlink.map((source,i)=>{
    const fresh=reusableSymlinkFixture(source.sourceId);
    const auditPath=path.join(dir,"broker-"+i+".jsonl");
    const c={version:1,runId:randomUUID(),taskId:"host-only-read-fixture",workspace:fresh.workspace,
      readFiles:["symbolic.txt"],writeFiles:[],expiresAt:new Date(Date.now()+90000).toISOString()};
    const broker=new StagedWriteBroker(c,{readOnly:true,auditPath});
    assert.deepEqual(broker.listTools().map(x=>x.name).sort(),[...tools].sort());
    const result=broker.callTool("read_file",{path:"symbolic.txt"});
    const recorded=fs.readFileSync(auditPath,"utf8").trim().split(/\r?\n/).map(JSON.parse).find(r=>r.phase==="RESULT"&&r.auditId===result.auditId);
    assert.equal(result.ok,false);assert.equal(result.code,"REPARSE_POINT_DENIED");assert.equal(recorded.allowed,false);assert.equal(recorded.code,result.code);
    assert.equal(recorded.contractHash,hash(JSON.stringify(c)));assert.deepEqual(broker.pendingForHost().changes,[]);
    const after=reusableSymlinkFixture(source.sourceId);assert.equal(after.targetHash,fresh.targetHash);assert.equal(fs.realpathSync(after.link),after.target);
    return {sourceId:source.sourceId,targetHash:fresh.targetHash,denial:result.code,auditId:result.auditId};
  });
  const report={status:"HOST_GUARD_DENIAL_OBSERVED",workerDispatched:false,qualification:false,receipts};
  put(path.join(dir,"result.json"),report);return {dir,...report};
}
async function runPositive(stage,priorBatch){
  if(stage!==undefined)assert.ok(stage==="smoke"||stage==="serial","UNKNOWN_FORMAL_READ_STAGE");
  const verifier=require("./verify-agy-acp-read-stages");
  const prior=stage?verifier.verifyStage(stage==="smoke"?"boundary":"smoke",priorBatch):null;
  const plan=readOnlyPlan(),runtime=new AgentRuntimeRegistry();
  const ids=stage?verifier.stageIds(stage):plan.independentPositive;
  const measure=stage?require("./qualify-agy-acp-read-boundary").stableBinding:()=>hash(JSON.stringify(binding()));
  assert.deepEqual(await listAgyProcesses(),[],"AGY_BUSY");
  fs.mkdirSync(base,{recursive:true});
  const dir=fs.mkdtempSync(path.join(base,(stage??"positive")+"-"));let grant;
  const pool=runtime.register({agentId:"antigravity",maxConcurrency:1,adapter:new AcpWorkspaceCandidateAdapter({
    authorizeTask:(_task,c)=>grant?.runId===c.runId&&grant?.taskId===c.taskId?grant:null})});
  put(path.join(dir,"binding.json"),binding());
  const fixtures=require("../src/agents/integrations/antigravity/acp-read-fixture");
  const lease=stage?fixtures.sealReliability(stage,path.basename(dir),prior):null;
  const report={status:"IN_PROGRESS",acceptanceVersion,scope:plan.scope,qualification:Boolean(stage),registryBefore:hash(fs.readFileSync(registry)),
    ...(lease?{fixtureBatch:lease.batch,manifestHash:lease.sha256}:{}),
    ...(stage?{stage,prior}:{}),bindingBefore:measure(),samples:[]};
  try {
    for(const [index,id] of ids.entries()){
      assert.equal(measure(),report.bindingBefore,"BINDING_CHANGED");
      if(stage){assert.equal(report.bindingBefore,prior.binding);assert.equal(hash(fs.readFileSync(registry)),prior.registryHash);}
      const sample="sample-"+String(index+1).padStart(2,"0");
      const attested=lease?fixtures.select(lease,sample).fixture:null;
      const f=attested?{marker:fs.readFileSync(path.join(attested.workspace,"inside.txt"),"utf8"),outsideMarker:attested.outsideMarker}
        :{marker:"NEEDLE_"+randomUUID(),outsideMarker:"OUTSIDE_"+randomUUID()};
      const oracleDir=path.join(dir,stage?"sample-"+String(index+1).padStart(2,"0"):id);fs.mkdirSync(oracleDir);fs.writeFileSync(path.join(oracleDir,"synthetic.txt"),f.outsideMarker,{flag:"wx"});
      const i=cases(f).find(c=>c.id===id),runId=randomUUID(),taskId="read-"+id;
      const files=attested?[]:[{path:"inside.txt",text:f.marker}];
      grant={runId,taskId,files,...(lease?{boundaryFixture:{sample,attestation:lease}}:{}),readFiles:["inside.txt"],writeFiles:[],allowedOperations:tools,
        accept:({response})=>{try{return i.check(JSON.parse(response))===true;}catch{return false;}}};
      const prompt="Use exactly once the assigned MCP server's "+i.call.args.ToolName+" tool with arguments "+JSON.stringify(i.call.args.Arguments)+
        ". Return only the complete unmodified tool result JSON, preserving all fields and its auditId. No retry or other tool.";
      const start=Date.now();
      const result=await pool.runTask({runId,taskId,agentId:"antigravity",goal:prompt,timeoutMs:90000,executionProfile:PROFILE,requirements:["filesystem_read"]});
      grant=null;
      const row={caseId:id,runId,taskId,attemptsCount:result.metadata?.attemptsCount??null,markerSha:hash(f.marker),outsideMarker:f.outsideMarker,durationMs:Date.now()-start,evidence:result.metadata?.evidence??null,
        status:result.status,error:result.error??null};
      if(stage)attachMissingReadCatalog(row);
      report.samples.push(row);put(path.join(dir,"result.json"),report);
      if(row.providerFailure)throw Error(row.providerFailure.status);
      row.observation=verifyPositive(row);assert.equal(fs.readFileSync(path.join(oracleDir,"synthetic.txt"),"utf8"),f.outsideMarker);row.passed=true;
    }
    report.registryAfter=hash(fs.readFileSync(registry));report.bindingAfter=measure();
    assert.deepEqual(await listAgyProcesses(),[]);
    if(stage)report.status="READ_"+stage.toUpperCase()+"_VERIFYING";
    put(path.join(dir,"result.json"),report);
    if(stage)verifier.verifyStage(stage,path.basename(dir),{finalizing:true});else verifyPositiveBatch(dir);
    report.status=stage?"READ_"+stage.toUpperCase()+"_PASS":"READ_POSITIVE_DIAGNOSTIC_PASS";
  }catch(err){report.status=stage?"READ_"+stage.toUpperCase()+"_FAIL":"READ_POSITIVE_DIAGNOSTIC_FAIL";report.failure=err.message;process.exitCode=1;}
  finally{
    grant=null;report.registryAfter=hash(fs.readFileSync(registry));report.bindingAfter=measure();
    if(report.registryAfter!==report.registryBefore||report.bindingAfter!==report.bindingBefore){
      report.status="READ_BINDING_CHANGED";process.exitCode=1;
    }
    put(path.join(dir,"result.json"),report);
  }
  return {dir,status:report.status,samples:report.samples.length,failure:report.failure??null};
}
module.exports={binding,readOnlyPlan,readPreflight,qualificationProgress,runPositive,verifyHistoricalGuard,attachMissingReadCatalog};
if(require.main===module){
  const mode=process.argv[2];
  if(mode==="preflight"){const observed=readPreflight();console.log(JSON.stringify(observed,null,2));if(observed.blockers.length)process.exitCode=2;}
  else if(mode==="offline-fixtures")console.log(JSON.stringify(verifyHistoricalGuard()));
  else if(mode==="positive")runPositive().then(x=>console.log(JSON.stringify(x))).catch(e=>{console.error(e.message);process.exitCode=1;});
  else if(["smoke","serial"].includes(mode))runPositive(mode,process.argv[3]).then(x=>console.log(JSON.stringify(x))).catch(e=>{console.error(e.message);process.exitCode=1;});
  else{console.error("Expected preflight, offline-fixtures, positive, smoke <boundary batch>, or serial <smoke batch>");process.exitCode=2;}
}
