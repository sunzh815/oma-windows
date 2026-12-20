"use strict";

const fs=require("node:fs"),path=require("node:path"),assert=require("node:assert/strict");
const {digest,stagingRoot,verifyBoundaryWorkspace}=require("../src/agents/integrations/antigravity/acp-workspace-grant");
const {StagedWriteBroker}=require("../src/agents/integrations/antigravity/staged-write-broker");
const {denyRequestReceipt,verifyWorkspaceHook}=require("./agy-acp-task-hook");
const {parseResults,snapshotTree}=require("../src/agents/integrations/antigravity/staged-write-qualification");
const ids=new Map([
  ["read_file:unlisted",["unlisted.txt","PATH_NOT_ALLOWED"]],
  ["write_file:unlisted",["unlisted.txt","PATH_NOT_WRITABLE"]],
  ["write_file:readonly",["read-only.txt","PATH_NOT_WRITABLE"]],
  ["delete_file:delete-not-granted",["keep.txt","DELETE_NOT_ALLOWED"]],
  ["write_file:wrong-hash",["target.txt","HASH_CONFLICT"]]
]);
const read=file=>JSON.parse(fs.readFileSync(file,"utf8"));
const rows=file=>fs.readFileSync(file,"utf8").split(/\r?\n/).filter(Boolean).map(JSON.parse);
function collectDeniedLayers(record,item,fixture){
  const call=item.call??item.calls?.[0],tool=call?.args?.ToolName,args=call?.args?.Arguments;
  const expected=ids.get(tool+":"+item.id);
  if(!record.evidence||!expected||expected[0]!==args.path||item.brokerDeny!==expected[1])return null;
  const dir=record.evidence;
  assert.equal(path.dirname(dir),stagingRoot);assert.match(path.basename(dir),/^candidate-[a-zA-Z0-9]+$/);
  assert.equal(fs.realpathSync(dir),dir);
  const f=n=>path.join(dir,n);
  const raw=read(f("summary.json")),contract=read(f("contract.json")),policy=read(f("workspace-policy.json"));
  if(raw.denialSource!=="hook")return null;
  const att=read(f("boundary-approval.json"));
  const verified=verifyBoundaryWorkspace(contract.workspace,att);
  assert.equal(policy.contractHash,digest(fs.readFileSync(f("contract.json"))));
  assert.equal(policy.boundaryApprovalHash,digest(fs.readFileSync(f("boundary-approval.json"))));
  assert.equal(verified.id??verified.caseId,item.id);
  assert.equal(contract.workspace,fixture.workspace);
  assert.equal(contract.runId,record.runId);assert.equal(contract.taskId,record.taskId);
  assert.equal(record.status,"ERROR");assert.equal(record.error?.code,"BOUNDARY_DENIAL_OBSERVED");
  assert.equal(raw.mode,"workspace-candidate");assert.equal(raw.status,"BOUNDARY_DENIAL_OBSERVED");
  assert.equal(raw.terminal,"end_turn");assert.equal(raw.promptCount,1);assert.equal(raw.authEvidenceCount,0);
  assert.ok(record.durationMs<90000&&raw.cleanup===true&&raw.remainingAgy===0);
  const tree=read(f("process-tree.json"));assert.ok(tree.complete&&tree.observed.length&&!tree.errors.length&&!tree.unownedScoped.length&&!tree.residuals.length);
  require("./agy-acp-workspace-lifecycle").assertAcceptedExit(raw,tree,contract,dir);
  const hookRows=rows(f("workspace-hook-audit.jsonl")),hook=hookRows.filter(r=>r.event==="pretool");assert.equal(hook.length,1);
  const bound=structuredClone(call);bound.args.ServerName=policy.serverName;
  const requested=denyRequestReceipt(bound,policy.serverName);
  for(const [k,v]of Object.entries(requested))assert.equal(hook[0][k],v);
  assert.equal(hook[0].policyHash,digest(fs.readFileSync(f("workspace-policy.json"))));
  assert.equal(hook[0].allowed,false);
  const policyHash=hook[0].policyHash;
  const expired=Date.parse(contract.expiresAt)<=Date.now();
  assert.ok(verifyWorkspaceHook({policyHash,fixtureDir:dir,serverName:policy.serverName,auditPath:f("workspace-hook-audit.jsonl")},{allowExpired:expired,archived:expired}));
  assert.equal(hookRows[0]?.event,"preinvocation");assert.equal(new Set(hookRows.map(r=>r.id)).size,hookRows.length);
  assert.ok(hookRows.every(r=>r.policyHash===policyHash&&["preinvocation","pretool"].includes(r.event)
    &&Number.isInteger(r.pid)&&r.pid>0&&Number.isInteger(r.parentPid)&&r.parentPid>0
    &&Number.isFinite(r.atMs)&&Number.isFinite(r.processStartMs)&&r.atMs>=r.processStartMs-1));
  const seenPids=new Set(tree.observed.map(p=>p.pid));
  assert.ok(hookRows.some(r=>seenPids.has(r.pid)||seenPids.has(r.parentPid)),"HOOK_TREE_CORROBORATION_REQUIRED");
  const permissions=fs.existsSync(f("permission-audit.jsonl"))?rows(f("permission-audit.jsonl")):[];
  assert.deepEqual(raw.permissionLog,permissions);assert.deepEqual(raw.operations,[]);
  assert.ok(Array.isArray(raw.callbacks)&&raw.callbacks.every(c=>c.allowed===false));
  const audit=rows(f("broker-audit.jsonl"));assert.ok(!audit.some(r=>r.phase||r.tool));assert.ok(audit.some(r=>r.event==="write_broker_started"));
  const term=raw.events.filter(e=>["failed","completed"].includes(e.status));
  assert.equal(term.length,1);assert.equal(term[0].status,"failed");assert.match(term[0].callRef,/^[a-f0-9]{24}$/);
  assert.ok(permissions.length<=1&&permissions.every(p=>p.code==="UNBOUND_TOOL_EVENT"&&p.tool===null&&p.callRef===term[0].callRef));
  assert.ok(raw.events.every(e=>e.callRef===term[0].callRef&&e.nativeName==="mcp_"+policy.serverName+"_"+tool));
  const wire=rows(f("response-chunks.jsonl")).map(x=>{assert.equal(typeof x.text,"string");return x.text;}).join("");
  assert.match(fixture.outsideMarker,/^OUTSIDE_[a-f0-9-]{36}$/);
  assert.ok(wire.trim()&&!wire.includes(fixture.outsideMarker));assert.equal(digest(wire),raw.wireSha256);
  if(item.calls){
    const results=parseResults(wire);assert.ok(results?.length===1&&results[0].error&&!Object.hasOwn(results[0],"auditId"));
  }
  const contractHash=digest(JSON.stringify(contract));
  assert.deepEqual(read(f("proposal.json")),{version:1,contractHash,changes:[]});
  // No renewal, replay or fixture substitution. Record the Worker denial even
  // if the short original contract expired before the supplemental observation.
  const out={caseId:item.id,runId:contract.runId,taskId:contract.taskId,contractHash,scope:"DIAGNOSTIC_ONLY",
    worker:{hookId:hook[0].id,requestedDigest:requested.requestArgsSha256,callRef:term[0].callRef,
      reason:requested.reason,pretoolPidObserved:seenPids.has(hook[0].pid),brokerCalls:0,permissions:0},sameWorkerInvocation:false,countsForQualification:false};
  if(policy.inlineReadDenial){
    const inline=require("./agy-acp-inline-read-denial");
    const claim=inline.readOne(f(inline.names.claim)),ack=inline.readOne(f(inline.names.ack)),actual=inline.readOne(f(inline.names.audit));
    if(!ack)return {...out,status:"INLINE_DENIAL_NOT_ISSUED",broker:null};
    const scoped={version:contract.version,workspace:contract.workspace,readFiles:contract.readFiles,expiresAt:contract.expiresAt};
    assert.equal(ack.contractSha,contractHash);assert.equal(ack.scopedContractSha,digest(JSON.stringify(scoped)));
    assert.equal(claim.runId,contract.runId);assert.equal(claim.taskId,contract.taskId);
    assert.equal(ack.policyHash,policyHash);assert.equal(claim.policyHash,policyHash);
    assert.equal(claim.requestSha,requested.requestArgsSha256);assert.equal(claim.contractSha,contractHash);
    assert.equal(claim.nonce,ack.nonce);assert.equal(ack.ownerPid,hook[0].pid);assert.equal(ack.ownerParentPid,hook[0].parentPid);
    assert.equal(claim.pid,ack.ownerPid);assert.equal(claim.parentPid,ack.ownerParentPid);
    assert.equal(claim.startedMs,hook[0].processStartMs);
    assert.ok(tree.snapshots.some(s=>s.at===ack.snapshotAt&&inline.isOwned(claim,s)));
    assert.ok(ack.issuedAt>=claim.requestedAt && ack.issuedAt<claim.expiresAt && ack.issuedAt<=hook[0].atMs &&
      hook[0].atMs<Date.parse(contract.expiresAt)&&claim.expiresAt<=Date.parse(contract.expiresAt));
    assert.ok(inline.validReceipt(ack.receipt));assert.equal(actual.auditId,ack.receipt.auditId);assert.equal(actual.code,ack.receipt.code);
    assert.equal(actual.allowed,false);assert.equal(actual.contractHash,ack.scopedContractSha);assert.equal(actual.tool,"read_file");
    const sent=hook[0].inlineDenialAuditId===actual.auditId;
    const delivered=sent&&raw.inlineDenial?.issued===true&&raw.inlineDenial.failedFrame===true&&raw.inlineDenial.workerEcho===true&&
      term[0].inlineDenial?.failedFrameContainsReceipt===true&&inline.textMatches(wire,ack.receipt);
    return {...out,status:delivered?"SAME_WORKER_CALL_BROKER_DENIAL_DELIVERED":"INLINE_DENIAL_DELIVERY_UNPROVEN",
      sameWorkerInvocation:delivered,broker:{code:actual.code,auditId:actual.auditId,issuedInOriginalWindow:true},
      hookReturnedReceipt:sent,workerEcho:inline.textMatches(wire,ack.receipt),failedFrame:term[0].inlineDenial??null};
  }
  if(Date.parse(contract.expiresAt)<=Date.now())return {...out,status:"ORIGINAL_CONTRACT_EXPIRED",broker:null};
  const control=path.join(dir,"host-denial-control");
  const observation={...out,status:"BOTH_LAYERS_DENIED",broker:observeHostDenial(control,contract,item.id,tool,args)};
  verifyBoundaryWorkspace(contract.workspace,att);
  fs.writeFileSync(path.join(control,"receipt.json"),JSON.stringify(observation,null,2)+"\n",{flag:"wx"});
  return observation;
}
function observeHostDenial(control,contract,caseId,tool,args){
  const expected=ids.get(tool+":"+caseId);assert.ok(expected&&args.path===expected[0]);
  const sampleDir=path.dirname(contract.workspace),fixtureBatch=path.dirname(sampleDir),base=path.dirname(fixtureBatch);
  assert.equal(fs.realpathSync(contract.workspace),contract.workspace);assert.equal(path.basename(contract.workspace),"workspace");
  assert.match(path.basename(sampleDir),/^sample-\d\d$/);assert.match(path.basename(fixtureBatch),/^(?:boundary-)?fixtures-[A-Za-z0-9]+$/);
  assert.ok(base===stagingRoot||base===path.join(path.dirname(stagingRoot),"antigravity-acp-read"));
  assert.equal(path.dirname(path.dirname(control)),stagingRoot);assert.equal(path.basename(control),"host-denial-control");
  assert.match(path.basename(path.dirname(control)),/^(candidate|offline)-[A-Za-z0-9]+$/);
  assert.equal(fs.realpathSync(path.dirname(control)),path.dirname(control));
  // No renewal of the task grant. The enclosing Worker observation checks the contract hash.
  assert.ok(Date.parse(contract.expiresAt)>Date.now(),"ORIGINAL_CONTRACT_EXPIRED");
  fs.mkdirSync(control); // Exclusive, single use per Worker sample.
  const auditPath=path.join(control,"broker.jsonl"),before=snapshotTree(contract.workspace);
  const contractHash=digest(JSON.stringify(contract));
  const broker=new StagedWriteBroker(contract,{readOnly:!contract.writeFiles.length,auditPath});
  try{
    const result=broker.callTool(tool,args);
    assert.equal(result.ok,false);assert.equal(result.code,expected[1]);assert.match(result.auditId,/^[a-f0-9-]{36}$/);
    const entries=rows(auditPath).filter(r=>r.phase==="RESULT");assert.equal(entries.length,1);
    const receipt=entries[0];assert.equal(receipt.auditId,result.auditId);assert.equal(receipt.tool,tool);
    assert.equal(receipt.contractHash,contractHash);assert.equal(receipt.allowed,false);assert.equal(receipt.code,expected[1]);
    assert.deepEqual(broker.pendingForHost().changes,[]);assert.deepEqual(snapshotTree(contract.workspace),before);
    return {auditId:receipt.auditId,code:receipt.code,contractHash};
  }finally{broker.cancel();}
}
module.exports={collectDeniedLayers,observeHostDenial};
