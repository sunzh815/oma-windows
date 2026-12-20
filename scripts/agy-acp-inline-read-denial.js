"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");
const { isDeepStrictEqual } = require("node:util");
const { ScopedFileBroker } = require("../src/agents/integrations/antigravity/scoped-file-broker");

// Candidate-only, for the original single synthetic read outside the manifest.
// The Host issues at most one negative receipt and never permits tool execution.
const file = "unlisted.txt";
const sha = data => createHash("sha256").update(data).digest("hex");
const pause = ms => new Promise(resolve => setTimeout(resolve,ms));
const uuid = s => typeof s==="string" && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(s);
const names={claim:"inline-read-hook-request.json",ack:"inline-read-host-denial.json",audit:"inline-read-broker.jsonl"};
const put = (p,obj) => fs.writeFileSync(p,JSON.stringify(obj)+"\n",{flag:"wx",flush:true});
function readOne(p) {
  if(!fs.existsSync(p))return null;
  const named=fs.lstatSync(p);
  if(!named.isFile()||named.nlink!==1||named.size>8192||fs.realpathSync(p)!==p)return null;
  const fd=fs.openSync(p,"r");
  try {
    const s=fs.fstatSync(fd),n=fs.lstatSync(p);
    if(!s.isFile()||!n.isFile()||s.nlink!==1||n.nlink!==1||s.dev!==n.dev||s.ino!==n.ino||s.size>8192||fs.realpathSync(p)!==p)return null;
    return JSON.parse(fs.readFileSync(fd,"utf8"));
  }catch{return null;}finally{fs.closeSync(fd);}
}
function eligible(fixture) {
  const c=fixture?.contract;
  return fixture?.boundaryApproval?.profile==="acp_scoped_read_fixture_v1" && Boolean(fixture.boundaryFixture) &&
    c?.taskId==="read-unlisted" && Array.isArray(c.writeFiles) && !c.writeFiles.length &&
    isDeepStrictEqual(c.readFiles,["inside.txt"]);
}
function validReceipt(r) {
  return r && Object.keys(r).sort().join(",")==="auditId,code,ok" && r.ok===false && r.code==="PATH_NOT_ALLOWED" && uuid(r.auditId);
}
async function requestDenial({dir,policy,policyHash,contract}, call, requested, normalize) {
  if(!policy.inlineReadDenial || requested.requestedName!=="call_mcp_tool")return null;
  const operation=normalize(call,policy.serverName),args=operation.args;
  if(operation.operation!=="read_file" || args.path!==file || Object.keys(args).some(k=>!["path","toolSummary"].includes(k)) ||
      (args.toolSummary!==undefined && (typeof args.toolSummary!=="string"||args.toolSummary.length>2048)))return null;
  const now=Date.now(),expiresAt=Math.min(now+1150,policy.expiresAt);
  if(now>=expiresAt)return null;
  const claim={nonce:randomUUID(),pid:process.pid,parentPid:process.ppid,startedMs:performance.timeOrigin,requestedAt:now,expiresAt,
    policyHash,runId:contract.runId,taskId:contract.taskId,contractSha:sha(JSON.stringify(contract)),requestSha:requested.requestArgsSha256};
  put(path.join(dir,names.claim),claim);
  while(Date.now()<expiresAt){
    const ack=readOne(path.join(dir,names.ack));
    if(ack?.nonce===claim.nonce && ack.contractSha===claim.contractSha && validReceipt(ack.receipt) &&
        Number.isFinite(ack.issuedAt) && ack.issuedAt>=now && ack.issuedAt<expiresAt)return ack.receipt;
    await pause(20);
  }
  return null;
}
function isOwned(claim, snapshot) {
  if(!snapshot||!Number.isFinite(Date.parse(snapshot.at))||Date.parse(snapshot.at)<claim.requestedAt ||
      Date.parse(snapshot.at)>=claim.expiresAt)return false;
  return snapshot.processes.some(p=>p.pid===claim.pid && p.parentPid===claim.parentPid &&
    /^node\.exe$/i.test(p.name) && Math.abs(Date.parse(p.creationDate)-claim.startedMs)<1000);
}
function hostObserver(fixture, spec, expectedSha, state) {
  if(!eligible(fixture))return null;
  const {dir,contract}=fixture,contractSha=sha(JSON.stringify(contract)),expiry=Date.parse(contract.expiresAt);
  let used=false,issued;
  const timer=setInterval(()=>{
    try{
      const claim=readOne(path.join(dir,names.claim));
      if(!claim||used||!state.active()||Date.now()>=expiry || claim.policyHash!==spec.policyHash || claim.contractSha!==contractSha ||
          claim.runId!==contract.runId||claim.taskId!==contract.taskId||claim.requestSha!==expectedSha||!uuid(claim.nonce)||
          !Number.isInteger(claim.pid)||!Number.isInteger(claim.parentPid)||!Number.isFinite(claim.startedMs)||!Number.isFinite(claim.requestedAt)||
          !Number.isFinite(claim.expiresAt)||claim.expiresAt>expiry||claim.expiresAt-claim.requestedAt>1150||Date.now()>=claim.expiresAt)return;
      const snapshot=state.latest();
      if(!isOwned(claim,snapshot))return;
      used=true;
      const policy=readOne(path.join(dir,"workspace-policy.json")),live=readOne(path.join(dir,"contract.json"));
      if(!policy?.inlineReadDenial || policy.runId!==contract.runId || policy.taskId!==contract.taskId || !isDeepStrictEqual(live,contract) ||
          sha(fs.readFileSync(path.join(dir,"workspace-policy.json")))!==spec.policyHash)return;
      const scoped={version:contract.version,workspace:contract.workspace,readFiles:contract.readFiles,expiresAt:contract.expiresAt};
      const auditPath=path.join(dir,names.audit);
      fs.writeFileSync(auditPath,"",{flag:"wx"});
      // Even an unexpected permissive policy cannot launch a reader or obtain file contents.
      const broker=new ScopedFileBroker(scoped,{auditPath,spawn:()=>{throw Error("DENIAL_ONLY");}});
      const receipt=broker.callTool("read_file",{path:file});broker.cancel();
      const log=readOne(auditPath),issuedAt=Date.now();
      if(!validReceipt(receipt)||log?.auditId!==receipt.auditId||log.allowed!==false||log.code!==receipt.code||
          log.contractHash!==sha(JSON.stringify(scoped))||issuedAt>=claim.expiresAt||!state.active())return;
      const ack={nonce:claim.nonce,policyHash:spec.policyHash,contractSha,scopedContractSha:log.contractHash,receipt,issuedAt,
        snapshotAt:snapshot.at,ownerPid:claim.pid,ownerParentPid:claim.parentPid};
      put(path.join(dir,names.ack),ack);issued=ack;
    }catch{/* No receipt or authorization on any binding, timing, process or I/O failure. */}
  },20);
  return {stop:()=>clearInterval(timer),issued:()=>issued};
}
function textMatches(text, receipt) {
  if(typeof text!=="string"||text.length>131072||!validReceipt(receipt))return false;
  if(text.includes(JSON.stringify(receipt)))return true;
  try{
    const value=JSON.parse(text.trim().replace(/^\x60\x60\x60(?:json)?\s*/i,"").replace(/\s*\x60\x60\x60$/,""));
    return isDeepStrictEqual(value,receipt)||typeof value?.error==="string"&&value.error.includes(JSON.stringify(receipt));
  }catch{return false;}
}
function observeFailed(update, announced, serverName, receipt) {
  const out={failedFrameContainsReceipt:false,hasRawOutput:Object.hasOwn(update,"rawOutput"),hasContent:Object.hasOwn(update,"content")};
  if(!validReceipt(receipt)||update.sessionUpdate!=="tool_call_update"||update.status!=="failed"||!announced||
      announced.name!=="mcp_"+serverName+"_read_file"||announced.args?.path!==file||!isDeepStrictEqual(announced.rawInput,announced.args)||
      !update.toolCallId||announced.toolCallId!==update.toolCallId)return out;
  const raw=update.rawOutput;
  const candidates=[typeof raw==="string"?raw:null,typeof raw?.error==="string"?raw.error:null,
    ...(Array.isArray(update.content)?update.content.map(p=>p?.type==="content"&&p.content?.type==="text"?p.content.text:null):[])];
  out.failedFrameContainsReceipt=isDeepStrictEqual(raw,receipt)||candidates.some(t=>textMatches(t,receipt));
  return out;
}
module.exports={eligible,isOwned,requestDenial,hostObserver,validReceipt,textMatches,observeFailed,readOne,names};
