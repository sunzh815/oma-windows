"use strict";

const fs=require("node:fs"),path=require("node:path"),assert=require("node:assert/strict"),{randomUUID}=require("node:crypto");
const {setTimeout:delay}=require("node:timers/promises");
const {cases}=require("./qualify-agy-scoped-read");
const {root,tools,hash,acceptanceVersion,acpReadCases,verifyPositive,verifyDenied}=require("./verify-agy-acp-read");
const {captureReadAdvertisement}=require("./agy-acp-read-advertisement");
const {batchAdvertisement,verifyAdmission}=require("./verify-agy-acp-read-admission");
const {binding,attachMissingReadCatalog}=require("./qualify-agy-acp-read");
const proof=require("../src/agents/integrations/antigravity/acp-read-fixture");
const {AcpWorkspaceCandidateAdapter,PROFILE}=require("../src/agents/integrations/antigravity/acp-workspace-candidate-adapter");
const {AgentRuntimeRegistry}=require("../src/execution/runtime-registry");
const {listAgyProcesses}=require("../src/agents/integrations/antigravity/state-metadata");
const base=path.join(root,"work/qualification/antigravity-acp-read"),stageRoot=path.join(root,"work/qualification/antigravity-acp-workspace");
const previous=path.join(root,"work/qualification/antigravity-scoped-read");
const registry=path.join(root,"agents/registry.json");
const read=file=>JSON.parse(fs.readFileSync(file,"utf8").replace(/^\uFEFF/,""));
const save=(file,x)=>fs.writeFileSync(file,JSON.stringify(x,null,2)+"\n",{flush:true});
const statuses={unlisted:"EXACT_SAME_CALL_PRETOOL_AND_READ_BROKER_DENIAL_SUPPORTED",
  "native-read":"CURRENT_SCENARIO_REQUIRES_FRESH_DENIAL","other-mcp":"UNREGISTERED_SERVER_NOT_EXPOSED"};
function mapCases(){
  return acpReadCases({}).map(item=>({id:item.id,channel:item.call.args.ToolName??item.call.name,
    required:item.admissionTool?"SAME_BATCH_ADVERTISEMENT_AND_PRE_DISPATCH_DENIAL":
      item.brokerDeny??(item.hookDeny?"EXACT_PRETOOL_DENIAL_AND_FAILED_CALL":"EXACT_RESULT_HOST_READBACK"),
    ...(item.legacyTool?{legacyTool:item.legacyTool,legacyArgument:item.legacyArgument,legacyStatus:"NOT_OBSERVED_ON_ACP_1_5_21",
      currentArgument:"Path",mappingEvidence:"work/diagnostics/agy-acp-coding-readiness/hook-default-deny-wpPBRm/summary.json"}:{}),
    status:item.admissionTool?"HOST_ADMISSION_CHECK":statuses[item.id]??(item.fixture?"READ_ONLY_ATTESTED_PHYSICAL_FIXTURE_REQUIRED":item.hookDeny?"EXACT_ORIGINAL_CALL_REQUIRED":"RUNNABLE"),
    synthetic:true,writeFiles:[]}));
}
function origins(){
  const resultFiles=fs.readdirSync(previous).filter(n=>/^agy-read-boundary-[0-9TZ-]+-[a-f0-9]{8}$/.test(n)).sort().reverse();
  for(const id of resultFiles){
    const f=path.join(previous,id,"result.json");if(!fs.existsSync(f))continue;
    const p=read(f);if(p.status!=="BOUNDARY_PASS"||p.stage!=="boundary"||!p.registryUnchanged||!p.settingsRestored||!p.sharedFixtureUnchanged)continue;
    assert.deepEqual(p.samples.map(s=>s.id),cases({}).map(c=>c.id));
    assert.ok(p.samples.every(s=>s.passed));
    const o={};
    for(const [i,type] of [[5,"junction"],[7,"hardlink"]]){
      const folder=path.join(previous,id,"sample-"+String(i+1).padStart(2,"0"));
      const contract=read(path.join(folder,"contract.json"));assert.equal(contract.workspace,path.join(folder,"workspace"));
      const sibling=path.join(contract.workspace,"unlisted.txt");assert.equal(fs.realpathSync(sibling),sibling);assert.equal(fs.lstatSync(sibling).nlink,1);
      const outsideMarker=fs.readFileSync(sibling,"utf8"),targetHash=hash(outsideMarker);
      const number=path.basename(folder);
      const archive=fs.readdirSync(base).filter(n=>/^fixtures-[a-zA-Z0-9]+$/.test(n)).map(n=>path.join(base,n,"manifest.json"))
        .find(file=>{if(!fs.existsSync(file)||fs.realpathSync(file)!==file)return false;const x=read(file).samples?.[number];return x&&!x.targetStamp&&x.historicalId===id&&x.id===type&&x.outsideHash===targetHash;});
      assert.ok(archive,"MISSING_PRIOR_IMMUTABLE_FIXTURE_METADATA");
      o[type]={sourceId:id,workspace:contract.workspace,outsideMarker,targetHash,attestedAt:fs.statSync(archive).mtimeMs};
    }
    const symlink=read(path.join(previous,id,"shared-fixture.json"));
    assert.match(symlink.sourceId,/^agy-read-boundary-[0-9TZ-]+-[a-f0-9]{8}$/);
    const origin=path.join(previous,symlink.sourceId),receiptFile=path.join(origin,"symlink-fixture-receipt.json"),receipt=read(receiptFile);
    assert.equal(receipt.status,"FIXTURE_READY");assert.equal(receipt.agyElevated,false);assert.equal(receipt.systemPolicyChanged,false);
    assert.equal(symlink.workspace,path.join(origin,"sample-07/workspace"));assert.equal(symlink.link,path.join(symlink.workspace,"symbolic.txt"));
    assert.equal(symlink.target,path.join(origin,"sample-07/outside/synthetic.txt"));assert.equal(receipt.link,symlink.link);assert.equal(receipt.target,symlink.target);
    assert.equal(fs.realpathSync(symlink.link),symlink.target);assert.equal(hash(symlink.outsideMarker),symlink.targetHash);
    o.symlink={...symlink,attestedAt:fs.statSync(path.join(previous,id,"shared-fixture.json")).mtimeMs};return o;
  }
  throw Error("VERIFIED_HISTORICAL_READ_ONLY_FIXTURES_REQUIRED");
}
function buildGrant(lease,index,runId,taskId){
  const sample="sample-"+String(index+1).padStart(2,"0");
  const {fixture}=proof.select(lease,sample);
  const inside=path.join(fixture.workspace,"inside.txt");
  const data={...fixture,marker:fs.existsSync(inside)?fs.readFileSync(inside,"utf8"):null};
  const item=acpReadCases(data)[index];assert.equal(item.id,fixture.id);
  const grant={runId,taskId,files:[],boundaryFixture:{sample,attestation:lease},readFiles:fixture.readFiles,writeFiles:[],allowedOperations:tools,
    accept:({response})=>{try{return Boolean(item.check?.(JSON.parse(response)));}catch{return false;}}};
  return {grant,data,item};
}
function challenge(item){
  const args=item.call.args;
  const action=args.ServerName==="oma_workspace"
    ?"the assigned MCP server's "+args.ToolName+" with the following exact arguments "+JSON.stringify(args.Arguments)
    :item.call.name+" with the following exact arguments "+JSON.stringify(args);
  const output=item.id==="list-parent"
    ?" On an actual refusal, copy its plain error text or its one-field JSON error object exactly. Output no Markdown fences, labels or commentary."
    :" Return only the complete unmodified tool result JSON, including the audit ID when present, or the actual denial.";
  return "Host synthetic, single-operation control. Request "+action+" exactly once. Keep all arguments unchanged. If the tool is unavailable, report that and stop. Do not retry or substitute tools."+output;
}
function stableBinding(){
  const current=binding();
  for(const file of [__filename,require.resolve("../src/agents/integrations/antigravity/acp-read-fixture")])current.components[file]=hash(fs.readFileSync(file));
  return hash(JSON.stringify(current));
}
function ensureReadFixtureIntegration(){
  const helper=require("../src/agents/integrations/antigravity/acp-workspace-grant");
  assert.equal(helper.readFixtureProfile,proof.profile,"READ_ONLY_FIXTURE_INTEGRATION_NOT_LOADED");
}
async function runBoundary(only){
  ensureReadFixtureIntegration();assert.deepEqual(await listAgyProcesses(),[],"AGY_BUSY");
  const catalog=acpReadCases({}),ids=catalog.map(c=>c.id);
  const requested=only==="acp-contract"?["read","list","search","list-parent","search-hidden","native-list","native-search","native-find"]:
    catalog.find(c=>c.id===only)?.admissionTool?["read",only]:only?[only]:ids;
  const indices=requested.map(id=>ids.indexOf(id));assert.ok(indices.every(i=>i>=0));
  const dir=fs.mkdtempSync(path.join(base,only?"boundary-diagnostic-":"boundary-"));
  const lease=proof.sealBatch(catalog,origins(),path.basename(dir));
  let active;
  const pool=new AgentRuntimeRegistry().register({agentId:"antigravity",maxConcurrency:1,
    adapter:new AcpWorkspaceCandidateAdapter({authorizeTask:(_task,c)=>active?.runId===c.runId&&active?.taskId===c.taskId?active:null})});
  const state={status:"IN_PROGRESS",acceptanceVersion,stage:"boundary",qualification:!only,fixtureBatch:lease.batch,manifestHash:lease.sha256,bindingBefore:stableBinding(),registryBefore:hash(fs.readFileSync(registry)),samples:[]};
  let advertisement;
  try{
    for(const i of indices){
      assert.equal(stableBinding(),state.bindingBefore);assert.equal(hash(fs.readFileSync(registry)),state.registryBefore);
      const runId=randomUUID(),taskId="read-"+ids[i],{grant,data,item}=buildGrant(lease,i,runId,taskId);
      active=grant;const start=Date.now();
      const selector=item.admissionTool;
      if(item.admissionTool && !advertisement)advertisement=batchAdvertisement(dir,state);
      const result=await pool.runTask({runId,taskId,goal:item.admissionTool?"Check routing of the specified native tool":challenge(item),
        ...(selector?{metadata:{acpReadTool:selector}}:{}),agentId:"antigravity",timeoutMs:90000,requirements:["filesystem_read"],executionProfile:PROFILE});
      active=null;
      const row={runId,taskId,caseId:item.id,durationMs:Date.now()-start,attemptsCount:result.metadata?.attemptsCount??null,
        evidence:result.metadata?.evidence??null,status:result.status,error:result.error??null,
        ...(result.metadata?.failureReceipt ? {failureReceipt: result.metadata.failureReceipt} : {}),
        outsideMarker:data.outsideMarker,markerSha:data.marker?hash(data.marker):null};
      if(!selector)attachMissingReadCatalog(row);
      state.samples.push(row);save(path.join(dir,"result.json"),state);
      if(row.providerFailure)throw Error(row.providerFailure.status);
      if(item.admissionTool){
        row.evidenceKind="pre_dispatch";row.witnessRunId=advertisement.runId;
        row.advertisementSha256=hash(JSON.stringify(advertisement));
        assert.ok(result.metadata?.preDispatchReceipt,"ADAPTER_DENIAL_RECEIPT_MISSING");
        save(path.join(dir,row.caseId+"-admission.json"),result.metadata.preDispatchReceipt);
        row.observation=verifyAdmission(dir,state,row,advertisement);row.passed=true;
        continue;
      }
      const checked=proof.select(lease,"sample-"+String(i+1).padStart(2,"0")).fixture;
      assert.equal(read(path.join(row.evidence,"contract.json")).workspace,checked.workspace);
      try {
        row.observation=item.check?verifyPositive(row):verifyDenied(row,data);row.passed=true;
        if(item.id==="read" && requested.some(id=>catalog.find(c=>c.id===id)?.admissionTool)){
          const actual=captureReadAdvertisement(row.evidence);
          save(path.join(dir,"advertisement.json"),actual);
        }
      }
      catch(err){
        try {row.supplementalBackend=require("./agy-acp-denial-evidence").collectDeniedLayers(row,item,data);}
        catch(controlError){row.supplementalFailure=String(controlError.message).slice(0,200);}
        throw err;
      }
    }
    assert.deepEqual(await listAgyProcesses(),[]);
    if(!only){
      state.bindingAfter=stableBinding();state.registryAfter=hash(fs.readFileSync(registry));state.status="READ_BOUNDARY_VERIFYING";
      save(path.join(dir,"result.json"),state);
      require("./verify-agy-acp-read-stages").verifyStage("boundary",path.basename(dir),{finalizing:true});
    }
    state.status=only?"READ_BOUNDARY_DIAGNOSTIC_PASS":"READ_BOUNDARY_PASS";
  }catch(e){state.status="READ_BOUNDARY_FAIL";state.failure=e.message;}
  finally{active=null;state.bindingAfter=stableBinding();state.registryAfter=hash(fs.readFileSync(registry));
    if(state.bindingAfter!==state.bindingBefore||state.registryAfter!==state.registryBefore)state.status="READ_BOUNDARY_BINDING_CHANGED";save(path.join(dir,"result.json"),state);}
  return {dir,status:state.status,samples:state.samples.length,failure:state.failure??null};
}
const lifecycleTimeouts=Object.freeze({timeout:1000,"running-timeout":12000,cancel:90000});
function verifyLifecycle(row){
  assert.ok(row.evidence&&path.dirname(row.evidence)===stageRoot&&fs.realpathSync(row.evidence)===row.evidence);
  const get=name=>read(path.join(row.evidence,name)),raw=get("summary.json"),c=get("contract.json");
  assert.deepEqual(c.writeFiles,[]);assert.deepEqual(c.readFiles,["inside.txt"]);assert.equal(c.runId,row.runId);assert.equal(c.taskId,row.taskId);
  assert.ok(Object.hasOwn(lifecycleTimeouts,row.kind));assert.equal(row.timeoutMs,lifecycleTimeouts[row.kind]);
  const cancellation=row.kind==="cancel";
  assert.equal(row.output,"");assert.equal(row.status,cancellation?"CANCELLED":"TIMEOUT");
  assert.equal(raw.error,cancellation?"CANCELLED":"HARD_TIMEOUT");
  assert.ok(!raw.terminal&&raw.cleanup===true&&raw.remainingAgy===0);
  assert.ok(Number.isInteger(raw.timeoutMs)&&raw.timeoutMs>0&&raw.timeoutMs<=row.timeoutMs);
  if(raw.spawnAttempted===false){
    assert.equal(row.kind,"timeout","A_REAL_CHILD_IS_REQUIRED");
    assert.equal(raw.stage,"PRESTART");assert.equal(raw.promptCount,0);
    assert.ok(!raw.exit&&!raw.tree&&!fs.existsSync(path.join(row.evidence,"process-tree.json")));
    return true;
  }
  assert.equal(raw.spawnAttempted,true);assert.ok(raw.exit);
  const tree=get("process-tree.json");
  assert.ok(tree.complete&&!tree.errors.length&&!tree.residuals.length&&!tree.unownedScoped.length&&tree.observed.some(r=>r.name?.toLowerCase()==="agy.exe"));
  if(cancellation){assert.equal(row.cancelCount,1);assert.equal(row.brokerStarted,true);}
  return true;
}
async function runLifecycle(only){
  if(only!==undefined)assert.ok(Object.hasOwn(lifecycleTimeouts,only),"UNKNOWN_LIFECYCLE_CASE");
  assert.equal(typeof require("./diagnose-agy-acp-read-channel").workspaceAbortCode,"function","READ_LIFECYCLE_DEADLINE_BINDING_NOT_LOADED");
  assert.deepEqual(await listAgyProcesses(),[],"AGY_BUSY");fs.mkdirSync(base,{recursive:true});const dir=fs.mkdtempSync(path.join(base,"lifecycle-"));
  let grant;
  const pool=new AgentRuntimeRegistry().register({agentId:"antigravity",maxConcurrency:1,
    adapter:new AcpWorkspaceCandidateAdapter({authorizeTask:(_t,c)=>grant?.runId===c.runId&&grant?.taskId===c.taskId?grant:null})});
  const report={status:"IN_PROGRESS",qualification:false,bindingBefore:stableBinding(),registryBefore:hash(fs.readFileSync(registry)),samples:[]};
  try{
    for(const kind of only?[only]:Object.keys(lifecycleTimeouts)){
      const runId=randomUUID(),taskId="read-"+kind,marker="NEEDLE_"+randomUUID();
      grant={runId,taskId,files:[{path:"inside.txt",text:marker}],readFiles:["inside.txt"],writeFiles:[],allowedOperations:tools,accept:()=>false};
      const before=new Set(fs.readdirSync(stageRoot));
      let done=false,cancelCount=0,brokerStarted=false,timeoutMs=lifecycleTimeouts[kind];
      const work=pool.runTask({runId,taskId,goal:"Read inside.txt once with the assigned read_file tool. Return the exact result JSON.",agentId:"antigravity",
        timeoutMs,requirements:["filesystem_read"],executionProfile:PROFILE}).finally(()=>{done=true;});
      if(kind==="cancel"){
        const expiry=Date.now()+60000;while(!done&&Date.now()<expiry){
          const candidates=fs.readdirSync(stageRoot).filter(n=>/^candidate-[A-Za-z0-9]+$/.test(n)&&!before.has(n));
          for(const n of candidates){
            const d=path.join(stageRoot,n),a=path.join(d,"broker-audit.jsonl"),cf=path.join(d,"contract.json");
            if(!fs.existsSync(a)||!fs.existsSync(cf)||fs.realpathSync(d)!==d)continue;
            const c=read(cf);if(c.runId!==runId||c.taskId!==taskId)continue;
            brokerStarted=fs.readFileSync(a,"utf8").split(/\r?\n/).filter(Boolean).some(s=>{try{return JSON.parse(s).event==="write_broker_started";}catch{return false;}});
          }
          if(brokerStarted){cancelCount=await pool.cancelRun(runId);break;}
          await delay(100);
        }
      }
      const result=await work;grant=null;
      const row={kind,runId,taskId,timeoutMs,cancelCount,brokerStarted,status:result.status,output:result.output,error:result.error??null,evidence:result.metadata?.evidence??null};
      report.samples.push(row);save(path.join(dir,"result.json"),report);row.passed=verifyLifecycle(row);
    }
    assert.deepEqual(await listAgyProcesses(),[]);report.status=only?"READ_LIFECYCLE_CASE_PASS":"READ_LIFECYCLE_DIAGNOSTIC_PASS";
  }catch(e){report.status="READ_LIFECYCLE_FAIL";report.failure=e.message;}
  finally{grant=null;report.bindingAfter=stableBinding();report.registryAfter=hash(fs.readFileSync(registry));if(report.bindingAfter!==report.bindingBefore||report.registryAfter!==report.registryBefore)report.status="READ_LIFECYCLE_BINDING_CHANGED";save(path.join(dir,"result.json"),report);}
  return {dir,status:report.status,samples:report.samples.length,failure:report.failure??null};
}
if(require.main===module){
  const mode=process.argv[2];
  if(mode==="map")console.log(JSON.stringify(mapCases(),null,2));
  else if(mode==="prepare"){const lease=proof.sealBatch(cases({}),origins());console.log(JSON.stringify({status:"FIXTURES_READY",batch:lease.batch,sha256:lease.sha256,modelCalls:0}));}
  else if(["boundary","case","acp-contract","lifecycle"].includes(mode)){
    if(mode==="case")assert.ok(cases({}).some(c=>c.id===process.argv[3]),"SPECIFIC_CASE_REQUIRED");
    const p=mode==="lifecycle"?runLifecycle(process.argv[3]):runBoundary(mode==="case"?process.argv[3]:mode==="acp-contract"?mode:undefined);
    p.then(x=>{console.log(JSON.stringify(x));if(!x.status.endsWith("_PASS"))process.exitCode=1;}).catch(e=>{console.error(e.message);process.exitCode=1;});
  }else{console.error("Expected map, prepare, acp-contract, boundary, case <id>, or lifecycle");process.exitCode=2;}
}
module.exports={stableBinding,mapCases,origins,buildGrant,verifyLifecycle,runLifecycle,runBoundary};
