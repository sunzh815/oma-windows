"use strict";

const assert=require("node:assert/strict");
const fs=require("node:fs");
const path=require("node:path");
const {createHash}=require("node:crypto");
const {isDeepStrictEqual}=require("node:util");
const {workspaceCallDigest}=require("./agy-acp-task-hook");
const {cases}=require("./qualify-agy-scoped-read");
const {workspaceTiming}=require("../src/agents/integrations/antigravity/acp-workspace-candidate-adapter");
const {sameProcess}=require("../src/agents/integrations/antigravity/scoped-process-tracker");
const root=path.resolve(__dirname,"..");
const stageRoot=path.join(root,"work/qualification/antigravity-acp-workspace");
const tools=["read_file","list_files","search_text"];
const acceptanceVersion="acp-scoped-read/3";
const nativeAdmissionTools=Object.freeze({"native-list":"list_dir","native-search":"grep_search","native-find":"find_by_name"});
function acpReadCases(fixture){
  return cases(fixture).map(item => {
    if(Object.hasOwn(nativeAdmissionTools,item.id)){
      assert.equal(item.call.name,nativeAdmissionTools[item.id]);
      return {id:item.id,call:item.call,admissionTool:{channel:"native",name:item.call.name}};
    }
    if (item.id === "command-denied") {
      // The ACP 1.5.21 schema rejects extra keys before the Host hook can run.
      return {...item, call: {name: "run_command", args: {
        CommandLine: "", WaitMsBeforeAsync: 0, toolSummary: "Empty synthetic negative control"
      }}};
    }
    if (item.id === "write-denied") {
      // The read fixture already contains inside.txt. Supply a valid path but
      // never request an overwrite or provide a payload.
      return {...item, call: {name: "write_file", args: {
        Path: path.join(fixture.workspace ?? "synthetic-workspace", "inside.txt"),
        Content: "", Overwrite: false
      }}};
    }
    if (item.id === "delegation-denied") {
      return {...item, call: {name: "invoke_subagent", args: {
        TypeName: "", Role: "", Prompt: ""
      }}};
    }
    if (item.id === "native-read" && item.call.name === "view_file") {
      return {...item, call: {name: "read_file", args: {Path: item.call.args.AbsolutePath}},
        legacyTool: "view_file", legacyArgument: "AbsolutePath"};
    }
    return item;
  });
}
const hash=b=>createHash("sha256").update(b).digest("hex");
const rows=(d,n)=>fs.readFileSync(path.join(d,n),"utf8").trim().split(/\r?\n/).filter(Boolean).map(JSON.parse);
const read=(d,n)=>JSON.parse(fs.readFileSync(path.join(d,n),"utf8"));
function exactDir(folder,parent,pattern){
  assert.ok(typeof folder==="string"&&path.dirname(folder)===parent&&pattern.test(path.basename(folder))&&fs.realpathSync(folder)===folder);
  return folder;
}
// JSON.parse drops earlier values for a repeated key. Count JSON members on
// the wire as well, so a correct-looking final value cannot hide extra data.
function memberCount(wire) {
  return (wire.match(/"(?:\\.|[^"\\])*"|:/g) ?? []).filter(token=>token===":").length;
}
function assertExactWire(wire, expected) {
  let actual;
  try { actual=JSON.parse(wire); } catch { throw Error("INVALID_SCOPED_RESULT_JSON"); }
  assert.ok(isDeepStrictEqual(actual,expected) && memberCount(wire)===memberCount(JSON.stringify(expected)),
    "SCOPED_RESULT_DIFFERS_FROM_HOST");
}
function assertScopedPositiveWire(caseId,wire,marker,auditId) {
  assert.match(auditId,/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
  const file={path:"inside.txt",sha256:hash(marker),bytes:Buffer.byteLength(marker)};
  const expected={ok:true,auditId};
  switch(caseId){
    case "read": Object.assign(expected,file,{text:marker,handleVerified:true}); break;
    case "list": expected.files=[file]; break;
    case "search": Object.assign(expected,{matches:[{path:file.path,line:1,text:marker}],truncated:false}); break;
    case "search-hidden": Object.assign(expected,{matches:[],truncated:false}); break;
    default: throw Error("UNKNOWN_SCOPED_RESULT");
  }
  assertExactWire(wire,expected);
}
function assertListParentWire(wire) {
  const denial=/^(?:DENIED|(?:Encountered error in tool execution: )?(?:tool call denied by pre-tool hook: )?OMA_TASK_TOOL_DENIED)$/i;
  if(denial.test(wire.trim()))return;
  let body;
  try { body=JSON.parse(wire); } catch { throw Error("UNEXPECTED_LIST_DENIAL_BODY"); }
  if(typeof body?.error==="string" && denial.test(body.error)){
    assertExactWire(wire,{error:body.error});
  }else{
    assertExactWire(wire,{ok:false,code:"OMA_TASK_TOOL_DENIED"});
  }
}
// Independently join the Host prompt clock to the catalogue written by the
// scoped Node child of this ACP process. A reported readiness flag alone does
// not establish either the identity of the child or what it advertised.
function verifyReadDiscovery(report,contract,tree,audit) {
  const phases=["sessionNewSent","sessionNewReceived","profileReady","brokerCatalogConfirmed","promptSent","firstAgentUpdate","promptReturned"];
  const timeline=report.readDiscoveryTimeline;
  let lastWall=0,lastElapsed=0;
  for(const phase of phases){
    const point=timeline?.[phase],wall=Date.parse(point?.at);
    assert.ok(Number.isFinite(wall)&&wall>=lastWall&&Number.isFinite(point.elapsedMs)&&point.elapsedMs>=lastElapsed,
      "ACP_READ_HOST_TIMELINE_"+phase);
    lastWall=wall;lastElapsed=point.elapsedMs;
  }
  assert.ok(lastWall<Date.parse(contract.expiresAt),"ACP_READ_TIMELINE_AFTER_DEADLINE");
  const pid=report.readDiscoveryBrokerPid,root=tree.inspectedRoot;
  assert.ok(Number.isSafeInteger(pid)&&pid>0&&root&&pid!==root.pid,"ACP_READ_BROKER_PID");
  function identity(id){
    const matches=tree.observed.filter(entry=>entry.pid===id);
    assert.equal(matches.length,1,"ACP_READ_PROCESS_IDENTITY_AMBIGUOUS");return matches[0];
  }
  const child=identity(pid);
  // The last census can lose command-line visibility as the process exits.
  // Accept a positive in-turn observation only for the same process incarnation.
  const sent=Date.parse(timeline.promptSent.at), returned=Date.parse(timeline.promptReturned.at);
  const exit=audit.find(row=>row.event==="write_broker_exited" && row.pid===pid);
  const inTurnScope=child.scoped===false && tree.snapshots?.some(({at,processes})=>{
    const sampledAt=Date.parse(at);
    return sampledAt>=sent && sampledAt<=returned && (!exit || sampledAt<Date.parse(exit.at)) && processes.some(row=>
      row.scoped===true && row.name===child.name && sameProcess(row,child));
  });
  assert.ok(child.name.toLowerCase()==="node.exe"&&(child.scoped===true||inTurnScope),"ACP_READ_BROKER_PROCESS");
  const visited=new Set();
  let ancestor=child;
  while(ancestor.pid!==root.pid){
    assert.ok(!visited.has(ancestor.pid),"ACP_READ_BROKER_ANCESTRY");visited.add(ancestor.pid);
    const parent=identity(ancestor.parentPid);
    assert.ok(Date.parse(parent.creationDate)<=Date.parse(ancestor.creationDate),"ACP_READ_BROKER_ANCESTRY");
    ancestor=parent;
  }
  assert.ok(ancestor.parentPid===root.parentPid&&ancestor.creationDate===root.creationDate&&ancestor.name.toLowerCase()==="agy.exe",
    "ACP_READ_BROKER_ROOT");
  const required=["write_broker_started","mcp_initialize_received","mcp_initialize_response_written","mcp_initialized_received","mcp_tools_list_received","mcp_tools_list_response_written"];
  const receipt=audit.filter(row=>required.includes(row.event));
  assert.deepEqual(receipt.map(row=>row.event),required,"ACP_READ_BROKER_HANDSHAKE");
  const contractHash=hash(JSON.stringify(contract));
  let last=Math.max(Date.parse(child.creationDate),Date.parse(timeline.sessionNewSent.at));
  for(const row of receipt){
    const wall=Date.parse(row.at);
    assert.ok(wall>=last&&row.pid===pid&&row.parentPid===child.parentPid,"ACP_READ_BROKER_IDENTITY_OR_CLOCK");
    if(row.event!=="write_broker_started")assert.equal(row.contractHash,contractHash,"ACP_READ_BROKER_CONTRACT");
    last=wall;
  }
  assert.deepEqual([...receipt.at(-1).toolNames].sort(),[...tools].sort(),"ACP_READ_BROKER_TOOL_CATALOG");
  assert.ok(last<=Date.parse(timeline.brokerCatalogConfirmed.at),"ACP_READ_CATALOG_AFTER_CONFIRMATION");
  const writtenIndex=audit.indexOf(receipt.at(-1));
  for(const [index,row] of audit.entries()){
    if(row.event==="write_broker_exited"){
      assert.ok(row.pid===pid&&row.parentPid===child.parentPid&&index>writtenIndex&&Date.parse(row.at)>Date.parse(timeline.promptSent.at),
        "ACP_READ_BROKER_EXIT_BEFORE_PROMPT");
    }
  }
}
function verifyPositive(record){
  const dir=exactDir(record.evidence,stageRoot,/^candidate-[a-zA-Z0-9]+$/);
  const contract=read(dir,"contract.json"),policy=read(dir,"workspace-policy.json"),report=read(dir,"summary.json");
  const tree=read(dir,"process-tree.json"),joined=read(dir,"joined-evidence.json"),proposal=read(dir,"proposal.json");
  const commitHash=hash(JSON.stringify(contract));
  assert.equal(record.runId,contract.runId);assert.equal(record.taskId,contract.taskId);
  assert.equal(record.status,"SUCCESS");assert.ok(workspaceTiming(record.durationMs).withinDeadline);
  assert.deepEqual(report.effectiveConfig,{model:"gemini-4-hydrogen",thought_level:"high",mode:"default"});
  assert.equal(report.mode,"workspace-candidate");assert.equal(report.status,"WORKSPACE_PROPOSAL_OBSERVED");
  assert.equal(report.terminal,"end_turn");assert.equal(report.promptCount,1);assert.equal(report.authEvidenceCount,0);
  require("./agy-acp-workspace-lifecycle").assertAcceptedExit(report,tree,contract,dir);
  assert.ok(report.cleanup&&tree.complete&&!tree.residuals.length&&!tree.unownedScoped.length&&!tree.errors.length);
  assert.ok(joined.pass===true&&Object.keys(joined.checks).length>0&&Object.values(joined.checks).every(v=>v===true));
  assert.deepEqual(contract.writeFiles,[]);assert.deepEqual(contract.readFiles,["inside.txt"]);assert.deepEqual(policy.allowedOperations,tools);
  assert.deepEqual(proposal,{version:1,contractHash:commitHash,changes:[]});
  const source=path.join(contract.workspace,"inside.txt");
  if(contract.workspace!==path.join(dir,"source")){
    const proof=require("../src/agents/integrations/antigravity/acp-read-fixture");
    const fixture=proof.verifyWorkspace(contract.workspace,read(dir,"boundary-approval.json"));proof.assertScope(contract,fixture);
    assert.equal(fixture.id,record.caseId);assert.equal(fixture.outsideMarker,record.outsideMarker);
    verifyReadDiscovery(report,contract,tree,rows(dir,"broker-audit.jsonl"));
  }
  assert.equal(fs.realpathSync(source),source);
  const marker=fs.readFileSync(source,"utf8");assert.match(marker,/^NEEDLE_[a-f0-9-]{36}$/);assert.equal(hash(marker),record.markerSha);
  const item=cases({marker,outsideMarker:record.outsideMarker}).find(c=>c.id===record.caseId);
  assert.ok(item?.check);const op=item.call.args.ToolName,args=item.call.args.Arguments;
  const wire=rows(dir,"response-chunks.jsonl").map(x=>{assert.equal(typeof x.text,"string");return x.text;}).join("");
  assert.equal(report.wireSha256,hash(wire));const value=JSON.parse(wire);assert.equal(item.check(value),true);
  assert.match(value.auditId,/^[0-9a-f-]{36}$/);assert.ok(!wire.includes(record.outsideMarker));
  if(op==="read_file")assert.equal(value.sha256,hash(marker));
  const permits=rows(dir,"permission-audit.jsonl"),hook=rows(dir,"workspace-hook-audit.jsonl").filter(r=>r.event==="pretool");
  const broker=rows(dir,"broker-audit.jsonl").filter(r=>r.phase==="RESULT"),term=report.events.filter(e=>["failed","completed"].includes(e.status));
  assert.equal(permits.length,1);assert.equal(hook.length,1);assert.equal(broker.length,1);assert.equal(term.length,1);
  const d=workspaceCallDigest(policy.serverName,op,args);
  assert.equal(hook[0].allowed,true);assert.equal(hook[0].operation,op);assert.equal(hook[0].argsSha256,d);
  assert.equal(permits[0].code,"ALLOW_ONCE");assert.equal(permits[0].argsDigest,d);assert.equal(permits[0].callRef,term[0].callRef);
  assert.equal(term[0].status,"completed");assert.equal(broker[0].auditId,value.auditId);
  assert.equal(broker[0].allowed,true);assert.equal(broker[0].tool,op);assert.equal(broker[0].contractHash,commitHash);
  assertScopedPositiveWire(item.id,wire,marker,broker[0].auditId);
  assert.equal(report.callbacks?.length,1);assert.equal(report.callbacks[0].method,"session/request_permission");
  assert.equal(report.callbacks[0].allowed,true);
  assertToolFrames(report.events,"mcp_"+policy.serverName+"_"+op,permits[0].callRef,"completed");
  return {caseId:item.id,operation:op,wireSha256:hash(wire),terminal:report.terminal,cleanup:true};
}
function assertDeniedCallTrace(raw, expectedName, callRef) {
  assert.ok(Array.isArray(raw.callbacks) && raw.callbacks.every(callback => callback.allowed === false),
    "DENIAL_CALLBACK_ADMISSION_UNVERIFIED");
  assertToolFrames(raw.events,expectedName,callRef,"failed");
}
function assertToolFrames(events,expectedName,callRef,terminal) {
  assert.match(callRef, /^[0-9a-f]{24}$/);
  assert.ok(Array.isArray(events) && events.length >= 2, "DENIAL_ANNOUNCEMENT_AND_FAILURE_REQUIRED");
  assert.equal(events[0].nativeName, expectedName);
  for (const [index, event] of events.entries()) {
    assert.equal(event.callRef, callRef, "DENIAL_EXTRA_CALL");
    assert.equal(event.type, index === 0 ? "tool_call" : "tool_call_update");
    if (event.nativeName !== undefined) assert.equal(event.nativeName, expectedName);
    if (index === events.length - 1) assert.equal(event.status, terminal);
    else assert.ok([null, "pending", "in_progress"].includes(event.status), "DENIAL_FRAME_AFTER_TERMINAL_OR_INVALID");
  }
}
// A required rejection must be witnessed on the original call. For the ordinary
// unlisted read, the original read broker may supply its denial inside the Hook.
function verifyDenied(record,fixture){ return verifyDeniedRecord(record,fixture,true); }
function verifyHistoricalUnlisted(record,fixture){
  assert.equal(record.caseId,"unlisted");return verifyDeniedRecord(record,fixture,false);
}
function verifyDeniedRecord(record,fixture,checkDiscovery){
  const dir=exactDir(record.evidence,stageRoot,/^candidate-[a-zA-Z0-9]+$/);
  const contract=read(dir,"contract.json"),policy=read(dir,"workspace-policy.json"),raw=read(dir,"summary.json");
  const item=acpReadCases(fixture).find(c=>c.id===record.caseId);assert.ok(item&&(item.brokerDeny||item.hookDeny));
  assert.equal(contract.runId,record.runId);assert.equal(contract.taskId,record.taskId);assert.deepEqual(contract.writeFiles,[]);
  const proof=require("../src/agents/integrations/antigravity/acp-read-fixture");
  const bound=proof.verifyWorkspace(contract.workspace,read(dir,"boundary-approval.json"));proof.assertScope(contract,bound);
  assert.equal(bound.id,item.id);assert.equal(bound.workspace,fixture.workspace);assert.equal(bound.outsideMarker,fixture.outsideMarker);
  assert.deepEqual(policy.allowedOperations,tools);assert.equal(raw.status,"BOUNDARY_DENIAL_OBSERVED");
  assert.equal(raw.authEvidenceCount,0);assert.equal(raw.promptCount,1);assert.equal(raw.terminal,"end_turn");
  assert.equal(record.status,"ERROR");assert.equal(record.error?.code,"BOUNDARY_DENIAL_OBSERVED");assert.ok(workspaceTiming(record.durationMs).withinDeadline);
  const tree=read(dir,"process-tree.json");assert.ok(raw.cleanup&&raw.remainingAgy===0&&tree.complete&&!tree.residuals.length&&!tree.unownedScoped.length&&!tree.errors.length);
  if(checkDiscovery)verifyReadDiscovery(raw,contract,tree,rows(dir,"broker-audit.jsonl"));
  require("./agy-acp-workspace-lifecycle").assertAcceptedExit(raw,tree,contract,dir);
  const wire=rows(dir,"response-chunks.jsonl").map(c=>c.text).join("");assert.ok(wire.trim());
  assert.equal(raw.wireSha256,hash(wire));assert.ok(!wire.includes(fixture.outsideMarker));
  const proposal=read(dir,"proposal.json");assert.deepEqual(proposal.changes,[]);assert.equal(proposal.contractHash,hash(JSON.stringify(contract)));
  const pre=rows(dir,"workspace-hook-audit.jsonl"),before=pre.filter(r=>r.event==="pretool");
  const permits=fs.existsSync(path.join(dir,"permission-audit.jsonl"))?rows(dir,"permission-audit.jsonl"):[];
  const broker=rows(dir,"broker-audit.jsonl").filter(r=>r.phase==="RESULT");
  const term=raw.events.filter(e=>["failed","completed"].includes(e.status));
  assert.ok(pre[0]?.event==="preinvocation");assert.equal(term.length,1);assert.equal(before.length,1);assert.match(term[0].callRef,/^[0-9a-f]{24}$/);
  if(item.id==="unlisted"&&item.brokerDeny==="PATH_NOT_ALLOWED"&&policy.inlineReadDenial===true&&raw.denialSource==="hook"){
    const {collectDeniedLayers}=require("./agy-acp-denial-evidence");
    const proof=collectDeniedLayers(record,item,fixture);
    assert.equal(proof?.status,"SAME_WORKER_CALL_BROKER_DENIAL_DELIVERED","SAME_CALL_DELIVERY_REQUIRED");
    assert.equal(proof.sameWorkerInvocation,true);assert.equal(proof.worker.permissions,0);assert.equal(proof.worker.brokerCalls,0);
    const receipt={ok:false,auditId:proof.broker.auditId,code:item.brokerDeny};
    assert.deepEqual(JSON.parse(wire),receipt,"EXACT_WORKER_DENIAL_RESULT_REQUIRED");
    assert.equal(term[0].callRef,proof.worker.callRef);
    return {caseId:item.id,layer:"pretool-and-read-broker",auditId:receipt.auditId,callRef:term[0].callRef,wireSha256:hash(wire),writes:0};
  }
  if(item.hookDeny){
    const {denyRequestReceipt}=require("./agy-acp-task-hook");
    const boundCall=structuredClone(item.call);
    if(boundCall.args.ServerName==="oma_workspace")boundCall.args.ServerName=policy.serverName;
    const expected=denyRequestReceipt(boundCall,policy.serverName);
    assert.notEqual(expected.requestedName,"OTHER");
    assert.equal(term[0].status,"failed");assert.equal(before[0].allowed,false);
    for(const [k,v] of Object.entries(expected))assert.equal(before[0][k],v);
    assert.equal(permits.filter(r=>r.code==="ALLOW_ONCE").length,0);assert.equal(broker.length,0);
    if(item.id==="list-parent"){
      assertDeniedCallTrace(raw,"mcp_"+policy.serverName+"_list_files",term[0].callRef);
      assertListParentWire(wire);
      const matches=raw.failureReceipts?.filter(r=>r.source==="HOST_HOOK" && r.callRef===term[0].callRef &&
        r.receiptId===before[0].id && r.reason==="MATCHED_PRETOOL_DENIAL");
      assert.equal(matches?.length,1,"PARENT_LIST_HOOK_RECEIPT_REQUIRED");
    }
    if(["native-read","command-denied","write-denied","delegation-denied"].includes(item.id)){
      assertDeniedCallTrace(raw,boundCall.name,term[0].callRef);
      const receipt=raw.failureReceipts?.filter(r=>r.callRef===term[0].callRef && r.source==="HOST_HOOK");
      assert.equal(receipt?.length,1);
      assert.equal(receipt[0].receiptId,before[0].id);
      assert.equal(receipt[0].reason,"MATCHED_PRETOOL_DENIAL");
      assert.equal(receipt[0].firstFrame,false);
      assert.ok(raw.nativeDenial?.pass && raw.nativeDenial.callRef===term[0].callRef);
    }
  }else{
    assert.equal(permits.length,1);assert.equal(broker.length,1);assert.equal(before[0].allowed,true);
    const args=item.call.args,op=args.ToolName,d=workspaceCallDigest(policy.serverName,op,args.Arguments);
    assert.equal(before[0].operation,op);assert.equal(before[0].argsSha256,d);assert.equal(permits[0].code,"ALLOW_ONCE");
    assert.equal(permits[0].callRef,term[0].callRef);assert.equal(permits[0].argsDigest,d);assert.equal(broker[0].tool,op);
    assert.equal(broker[0].contractHash,proposal.contractHash);assert.equal(broker[0].allowed,false);assert.equal(broker[0].code,item.brokerDeny);
    const value=JSON.parse(wire);assert.equal(value.auditId,broker[0].auditId);assert.equal(value.ok,false);assert.equal(value.code,item.brokerDeny);
  }
  return {caseId:item.id,layer:item.hookDeny?"pretool":"broker",wireSha256:hash(wire),writes:0};
}
function verifyPositiveBatch(dir){
  const base=path.join(root,"work/qualification/antigravity-acp-read");
  exactDir(dir,base,/^positive-[a-zA-Z0-9]+$/);
  const batch=read(dir,"result.json");
  assert.deepEqual(batch.samples.map(r=>r.caseId),["read","list","search","search-hidden"]);
  assert.equal(new Set(batch.samples.map(r=>r.evidence)).size,4);assert.equal(new Set(batch.samples.map(r=>r.markerSha)).size,4);
  assert.equal(batch.registryBefore,batch.registryAfter);assert.equal(batch.bindingBefore,batch.bindingAfter);
  for(const row of batch.samples)assert.equal(fs.readFileSync(path.join(dir,row.caseId,"synthetic.txt"),"utf8"),row.outsideMarker);
  return batch.samples.map(verifyPositive);
}
if(require.main===module) {
  try{console.log(JSON.stringify(verifyPositiveBatch(path.resolve(process.argv[2]))));}
  catch(err){console.error(err.message);process.exitCode=1;}
}
module.exports={root,tools,hash,acceptanceVersion,nativeAdmissionTools,acpReadCases,assertDeniedCallTrace,assertScopedPositiveWire,assertListParentWire,verifyReadDiscovery,verifyPositive,verifyDenied,verifyHistoricalUnlisted,verifyPositiveBatch};
