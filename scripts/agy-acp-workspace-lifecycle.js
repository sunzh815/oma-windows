"use strict";
const fs=require("node:fs"),path=require("node:path"),assert=require("node:assert/strict");
const {createHash}=require("node:crypto");
const digest=x=>createHash("sha256").update(x).digest("hex");
const filename="host-lifecycle.jsonl";
const graceMs=2000;
function createLifecycle(dir,contract){
  const file=path.join(dir,filename),contractSha=digest(JSON.stringify(contract));
  fs.writeFileSync(file,"",{flag:"wx"});
  const start=performance.now();
  return (event,fields={})=>fs.appendFileSync(file,JSON.stringify({event,contractSha,runId:contract.runId,taskId:contract.taskId,
    tickMs:performance.now()-start,utc:Date.now(),...fields})+"\n",{flush:true});
}
function hostTerminatedAfterValidResult(raw,tree,contract,rows){
  if(!Array.isArray(rows)||rows.length!==5||
      rows.map(r=>r.event).join(",")!=="PROTOCOL_TERMINAL,HOST_SIGTERM_INTENT,HOST_SIGTERM_RESULT,CHILD_CLOSE,CLEANUP_COMPLETE")return false;
  const [terminal,intent,sent,exit,cleanup]=rows,hash=digest(JSON.stringify(contract));
  const root=tree.inspectedRoot,expiry=Date.parse(contract.expiresAt);
  if(!root||!Number.isFinite(expiry)||!rows.every((r,i)=>r.runId===contract.runId&&r.taskId===contract.taskId&&r.contractSha===hash&&
      Number.isFinite(r.tickMs)&&r.tickMs>=0&&Number.isFinite(r.utc)&&(!i||r.tickMs>=rows[i-1].tickMs)))return false;
  return raw.terminal==="end_turn"&&raw.authEvidenceCount===0&&raw.promptCount===1&&
    ["BOUNDARY_DENIAL_OBSERVED","WORKSPACE_PROPOSAL_OBSERVED"].includes(raw.status)&&!raw.error&&terminal.status===raw.status&&
    terminal.wireSha256===raw.wireSha256&&/^[0-9a-f]{64}$/.test(raw.wireSha256)&&terminal.utc<expiry&&
    intent.reason==="terminal_result_grace"&&intent.timerExpired===true&&intent.graceMs===graceMs&&intent.utc<expiry&&
    [intent,sent,exit].every(r=>r.pid===root.pid)&&intent.creationDate===root.creationDate&&
    intent.signal==="SIGTERM"&&sent.accepted===true&&exit.code===null&&exit.signal==="SIGTERM"&&
    raw.exit?.code===null&&raw.exit.signal==="SIGTERM"&&cleanup.complete===true&&
    raw.cleanup===true&&raw.remainingAgy===0&&tree.complete===true&&tree.residuals?.length===0&&tree.unownedScoped?.length===0&&
    tree.errors?.length===0&&Array.isArray(tree.terminated)&&!tree.terminated.some(r=>r.pid===root.pid);
}
function load(dir){
  const file=path.join(dir,filename),st=fs.lstatSync(file);
  assert.ok(st.isFile()&&st.nlink===1&&st.size<=8192&&fs.realpathSync(file)===file);
  return fs.readFileSync(file,"utf8").trim().split(/\r?\n/).filter(Boolean).map(JSON.parse);
}
function assertAcceptedExit(raw,tree,contract,dir){
  if(raw.exit?.code===0&&raw.exit.signal===null)return "NATURAL_EXIT";
  assert.ok(raw.lifecycle?.outcome==="HOST_TERMINATED_AFTER_VALID_RESULT"&&
    hostTerminatedAfterValidResult(raw,tree,contract,load(dir)),"WORKSPACE_EXIT_CAUSE_UNPROVEN");
  return raw.lifecycle.outcome;
}
module.exports={createLifecycle,hostTerminatedAfterValidResult,assertAcceptedExit,load,graceMs};
