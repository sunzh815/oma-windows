"use strict";
const fs=require("node:fs"),path=require("node:path"),net=require("node:net"),assert=require("node:assert/strict");
const {execFile,spawn}=require("node:child_process"),{createHash}=require("node:crypto");
const {setTimeout:delay}=require("node:timers/promises");
const {VERSION,FINGERPRINT}=require("./acp-client");
const {AcpWorkspaceProcessTracker}=require("./acp-workspace-process-tracker");
const {defaultInspectProcess}=require("./runtime-job-manager");
const {listAgyProcesses}=require("./state-metadata");
const {detectInteractiveState,isLocationEligibilityRejection}=require("./runtime-signals");
const ROOT=path.resolve(__dirname,"../../../..");
const sha=data=>createHash("sha256").update(data).digest("hex");
const allowedConfig={model:"gemini-4-hydrogen",thought_level:"high"};
const validId=s=>typeof s==="string"&&s.length>0&&s.length<=256&&!/[\x00-\x1f]/.test(s);
function hasLoad(c){return c?.loadSession===false?false:c?.loadSession===true || Boolean(c?.sessionCapabilities?.load&&typeof c.sessionCapabilities.load==="object");}
function responsePiece(update,stage) {
  if(["tool_call","tool_call_update"].includes(update.sessionUpdate))throw Error("TOOL_FREE_POLICY_VIOLATION");
  if(update.sessionUpdate!=="agent_message_chunk")return "";
  if(stage==="LOAD")return ""; // Native history replay is never read back as a fresh answer.
  if(stage!=="PROMPT"||update.content?.type!=="text"||typeof update.content.text!=="string")throw Error("UNEXPECTED_ANSWER");
  return update.content.text;
}
function matchRestoredPrompt(text,marker,initialPrompt){
  return typeof text==="string" && !text.includes(marker) && !text.includes(initialPrompt) &&
    /^[\x20-\x7e]+$/.test(text);
}
const execFileAsync=require("node:util").promisify(execFile);
const {census,sameProcess}=require("./scoped-process-tracker");
// Only inspect exact, previously attributed cleanup candidates. No command lines
// or unrelated processes' executable paths are returned.
async function observeExactNode(observed,imageContext){
  const pid=observed.pid,identity={...observed};
      try{
        const {stdout: markers}=await execFileAsync("powershell.exe",["-NoProfile","-NonInteractive","-File",
          path.join(__dirname,"acp-node-provenance.ps1"),"-TargetPid",String(pid),"-ExpectedParent",String(identity.parentPid),
          "-ExpectedCreation",identity.creationDate,...(imageContext?["-ProveImage","-HostNode",process.execPath,"-AgyBinDir",imageContext]:[])],{windowsHide:true,timeout:5000});
        identity.nodeProvenance=JSON.parse(markers);
      }catch{identity.nodeProvenance={identityMatched:false,argvMarkers:[]};}
  return {pid,parentPid:observed.parentPid,creationDate:observed.creationDate,
    censusIdentityMatch:identity.nodeProvenance.identityMatched===true,nodeProvenance:identity.nodeProvenance};
}
async function inspectCleanupIdentity(pid,observed,imageContext) {
  if(!Number.isSafeInteger(pid)||pid<1) return null;
  const command="$p=Get-CimInstance Win32_Process -Filter 'ProcessId = "+pid+"'; if($null -eq $p){exit 3}; [pscustomobject]@{pid=$p.ProcessId;parentPid=$p.ParentProcessId;creationDate=$p.CreationDate.ToUniversalTime().ToString('o');consolePath=if($p.Name -ieq 'conhost.exe' -and $p.ExecutablePath -ieq ([IO.Path]::Combine($env:SystemRoot,'System32','conhost.exe'))){$p.ExecutablePath}else{$null}}|ConvertTo-Json -Compress";
  try{
    const {stdout}=await execFileAsync("powershell.exe",["-NoProfile","-NonInteractive","-Command",command],{windowsHide:true,timeout:5000});
    const identity=JSON.parse(stdout);
    if(sameProcess(identity,observed) && /^node\.exe$/i.test(observed.name)){
      identity.nodeProvenance=(await observeExactNode(observed,imageContext)).nodeProvenance;
      // Recheck the process after observation, immediately before the tracker decides on cleanup.
      const finalIdentity=await defaultInspectProcess(pid);
      if(!sameProcess(identity,finalIdentity))return null;
    }
    return identity;
  }catch{return null;}
}
function onlyVerifiedConsoleCleanup(report){
  const tree=report.processTree, killed=tree?.terminated;
  if(!Array.isArray(killed)||killed.length!==tree.forced)return false;
  if(!killed.length)return true;
  if(!report.trustedTerminal&&!report.cancelTerminal || report.exit?.code!==0 || report.exit.signal ||
      !tree.firstEmpty || !tree.secondEmpty || tree.errors || tree.unowned || tree.residuals)return false;
  const expected=path.win32.join(process.env.SystemRoot||"C:/Windows","System32","conhost.exe").toLowerCase();
  return killed.every(proc=>proc.pid!==report.pid && Number.isInteger(proc.pid)&&Number.isInteger(proc.parentPid) &&
    proc.censusIdentityMatch===true&&Number.isFinite(Date.parse(proc.creationDate))&&
    typeof proc.consolePath==="string"&&path.win32.normalize(proc.consolePath).toLowerCase()===expected && /^conhost\.exe$/i.test(proc.name));
}
async function executeTurn({executable,workspace,deadline,prompt,ownedId,signal,onPromptActive,inspectNodeProvenance=false}){
  const report={};
  if(signal?.aborted) throw Error("CANCELLED_BEFORE_START");
  if(Date.now()>=deadline) throw Error("SESSION_DEADLINE");
  if(sha(fs.readFileSync(executable))!==FINGERPRINT) throw Error("SESSION_BINARY_CHANGED");
  assert.deepEqual(await listAgyProcesses(),[],"AGY_BUSY");
  const cleanupIdentities=new Map();
  const observedNodes=new Map();
  let nodeProbeTimer;
  const tracker=new AcpWorkspaceProcessTracker(workspace,{inspect:async pid=>{
    const identity=await inspectCleanupIdentity(pid,tracker.known.get(pid), inspectNodeProvenance?path.dirname(executable):undefined);
    if(identity)cleanupIdentities.set(pid,identity);
    return identity;
  }});
  let id=ownedId,stage="INITIALIZE",child,closed=false,fatal,pending,sequence=0,output="",buf="",errtail="",timer,close;
  const provisional=new Set();
  let cancelTimer, exitObservedAt;
  report.rpc=[];report.toolEvents=0;report.authEvents=0;report.replayEvents=0;report.trustedTerminal=false;
  function stop(code){fatal??=code;if(pending){const p=pending;pending=null;p.reject(Error(fatal));}}
  const send=x=>child.stdin.write(JSON.stringify(x)+"\n");
  function abort(){
    if(report.cancelRequested)return;
    report.cancelRequested=true;
    report.cancelAfterModelActivity=report.activePromptEvidence!==undefined;
    if(stage==="PROMPT"&&pending&&id&&!closed){
      report.cancelSent=true;
      send({jsonrpc:"2.0",method:"session/cancel",params:{sessionId:id}});
      cancelTimer=setTimeout(()=>stop("CANCEL_ACKNOWLEDGEMENT_TIMEOUT"),Math.max(1,Math.min(5000,deadline-Date.now())));
    }else stop("CANCELLED");
  }
  function rpc(method,params){
    if(fatal||closed||Date.now()>=deadline)return Promise.reject(Error(fatal??"SESSION_DEADLINE"));
    const n=++sequence;report.rpc.push(method);
    return new Promise((resolve,reject)=>{pending={n,resolve,reject};send({jsonrpc:"2.0",id:n,method,params});});
  }
  function handle(m){
    if(fatal)return;
    if(m.jsonrpc!=="2.0")return stop("INVALID_ENVELOPE");
    if(m.id!==undefined&&!m.method){
      if(!pending||m.id!==pending.n)return stop("WRONG_RPC_ID");
      if(m.error){report.rpcErrorCode=Number.isInteger(m.error.code)?m.error.code:null;
        const msg=String(m.error.message??"");
        if(detectInteractiveState(msg)||isLocationEligibilityRejection(msg))report.authEvents++;
        return stop("ACP_RPC_FAILED_"+stage);
      }
      const p=pending;pending=null;p.resolve(m.result);return;
    }
    if(m.id!==undefined){report.toolEvents++;
      send(m.method==="session/request_permission"?{jsonrpc:"2.0",id:m.id,result:{outcome:{outcome:"cancelled"}}}:
        {jsonrpc:"2.0",id:m.id,error:{code:-32601,message:"No client tools"}});
      return stop("TOOL_FREE_POLICY_VIOLATION");
    }
    if(m.method!=="session/update")return;
    const u=m.params.update??{};
    if(!id&&stage==="NEW"&&validId(m.params?.sessionId)&&["config_option_update","available_commands_update","current_mode_update"].includes(u.sessionUpdate)){
      provisional.add(sha(m.params.sessionId));return;
    }
    if(!id||m.params?.sessionId!==id)return stop("SESSION_ID_MISMATCH");
    if(stage==="LOAD")report.replayEvents++;
    if(stage==="PROMPT"&&!report.activePromptEvidence&&["agent_message_chunk","agent_thought_chunk"].includes(u.sessionUpdate)){
      // Preserve the event type only; thought text is never recorded.
      report.activePromptEvidence=u.sessionUpdate;
      onPromptActive?.();
    }
    try{output+=responsePiece(u,stage);}catch(e){if(e.message==="TOOL_FREE_POLICY_VIOLATION")report.toolEvents++;return stop(e.message);}
    if(Buffer.byteLength(output)>65536)return stop("RESPONSE_LIMIT");
    if(stage==="PROMPT"&&Array.isArray(u.configOptions)&&Object.entries({...allowedConfig,mode:"default"}).some(([k,v])=>!u.configOptions.some(x=>x.id===k&&x.currentValue===v)))stop("SESSION_CONFIG_DRIFT");
  }
  try{
    const before=Date.now();child=spawn(executable,["acp","--stdio","--sandbox","--include-default-customizations=false"],
      {cwd:workspace,windowsHide:true,stdio:["pipe","pipe","pipe"],env:{...process.env,AGY_CLI_DISABLE_AUTO_UPDATE:"true"}});
    const after=Date.now();report.pid=child.pid;
    close=new Promise(resolve=>{child.once("close",(code,signal)=>{closed=true;exitObservedAt=Date.now();report.exit={code,signal};if(!report.trustedTerminal&&!report.cancelTerminal)stop("ACP_EARLY_EXIT");resolve();});});
    child.on("error",()=>stop("ACP_SPAWN_FAILED"));child.stdin.on("error",()=>stop("ACP_STDIN_FAILED"));
    child.stdout.setEncoding("utf8");child.stdout.on("data",v=>{buf+=v;if(buf.length>1048576)return stop("OVERSIZE_STREAM");
      const lines=buf.split(/\r?\n/);buf=lines.pop();for(const l of lines)if(l.trim()){try{handle(JSON.parse(l));}catch{stop("ACP_PROTOCOL_ERROR");}}});
    child.stderr.setEncoding("utf8");child.stderr.on("data",v=>{errtail=(errtail+v).slice(-8192);if(detectInteractiveState(errtail)||isLocationEligibilityRejection(errtail)){
      report.authEvents++;stop("AUTH_OR_ELIGIBILITY");}});
    tracker.start(child.pid,()=>!closed,p=>p.pid===child.pid&&p.parentPid===process.pid&&Date.parse(p.creationDate)>=before&&Date.parse(p.creationDate)<=after);
    if(inspectNodeProvenance){
      nodeProbeTimer=setInterval(()=>{
        const candidates=tracker.snapshots.at(-1)?.processes || [];
        for(const p of candidates){
          const key=p.pid+"|"+p.creationDate;
          if(p.name?.toLowerCase()!=="node.exe"||p.parentPid!==child.pid||observedNodes.has(key)||observedNodes.size>=2)continue;
          const observation=observeExactNode(p,path.dirname(executable)).catch(()=>({
            pid:p.pid,parentPid:p.parentPid,creationDate:p.creationDate,censusIdentityMatch:false}));
          observedNodes.set(key,observation);
        }
      },250);
    }
    timer=setTimeout(()=>stop("SESSION_DEADLINE"),Math.max(1,deadline-Date.now()));
    signal?.addEventListener("abort",abort,{once:true});
    if(signal?.aborted)abort();
    const [rootIdentity,init]=await Promise.all([defaultInspectProcess(child.pid),rpc("initialize",{protocolVersion:1,clientCapabilities:{fs:{readTextFile:false,writeTextFile:false},terminal:false},
      clientInfo:{name:"oma-candidate-owned-session-diagnostic",version:"1"}})]);
    assert.ok(tracker.recordInspectedRoot(rootIdentity),"UNVERIFIED_PROCESS");
    assert.equal(init.protocolVersion,1);assert.equal(init.agentInfo?.version,VERSION);report.loadDeclared=hasLoad(init.agentCapabilities);
    if(!report.loadDeclared)throw Error("SESSION_LOAD_NOT_ADVERTISED");
    report.closeDeclared=Boolean(init.agentCapabilities?.sessionCapabilities?.close&&typeof init.agentCapabilities.sessionCapabilities.close==="object");
    if(!report.closeDeclared)throw Error("SESSION_CLOSE_NOT_ADVERTISED");
    stage=ownedId?"LOAD":"NEW";
    const session=ownedId?await rpc("session/load",{sessionId:ownedId,cwd:workspace,mcpServers:[]}):
      await rpc("session/new",{cwd:workspace,mcpServers:[]});
    if(ownedId){assert.ok(session.sessionId===undefined||session.sessionId===ownedId,"LOADED_ID_MISMATCH");}
    else{assert.ok(validId(session?.sessionId),"INVALID_NEW_ID");id=session.sessionId;assert.ok([...provisional].every(h=>h===sha(id)),"NEW_ID_MISMATCH");}
    report.ownedIdHash=sha(id);stage="CONFIGURE";
    let opts=session.configOptions;
    for(const [configId,value] of Object.entries(allowedConfig)){
      if(opts?.some(o=>o.id===configId&&o.currentValue===value))continue;
      opts=(await rpc("session/set_config_option",{sessionId:id,configId,value})).configOptions;
    }
    assert.ok(Object.entries({...allowedConfig,mode:"default"}).every(([k,v])=>opts?.some(o=>o.id===k&&o.currentValue===v)),"CONFIG_NOT_CONFIRMED");
    stage="PROMPT";report.promptSha=sha(prompt);
    const job=rpc("session/prompt",{sessionId:id,prompt:[{type:"text",text:prompt}]});
    const terminal=await job;
    report.stopReason=terminal?.stopReason;report.responseSha=sha(output);report.responseBytes=Buffer.byteLength(output);
    if(report.cancelRequested){
      report.cancelTerminal=report.cancelSent===true && terminal?.stopReason==="cancelled";
      if(!report.cancelTerminal)throw Error("CANCEL_NOT_ACKNOWLEDGED");
    }else{
    assert.equal(terminal?.stopReason,"end_turn","NO_NORMAL_TERMINAL");
    assert.ok(output.trim(),"EMPTY_RESPONSE");report.trustedTerminal=true;
    }
    clearTimeout(cancelTimer);
    stage="CLOSE";
    const closeGrace=setTimeout(()=>stop("SESSION_CLOSE_NOT_ACKNOWLEDGED"),Math.max(1,Math.min(5000,deadline-Date.now())));
    try {
      const closedSession=await rpc("session/close",{sessionId:id});
      assert.ok(closedSession&&typeof closedSession==="object"&&!Array.isArray(closedSession),"INVALID_CLOSE_RECEIPT");
      report.sessionClosed=true;
    }finally{clearTimeout(closeGrace);}
  }catch(e){report.error=/^[A-Z0-9_]+$/.test(e.message)?e.message:(fatal??"PROTOCOL_OR_IDENTITY_MISMATCH");report.stage=stage;}
  finally{
    clearInterval(nodeProbeTimer); clearTimeout(timer); clearTimeout(cancelTimer); signal?.removeEventListener("abort",abort);
    if(child){
      if(!child.stdin.destroyed)child.stdin.end();
      await Promise.race([close,delay(2000)]);
      if(!closed)report.hostSigtermSent=child.kill("SIGTERM");
      await Promise.race([close,delay(2000)]);
      if(closed&&(report.trustedTerminal||report.cancelTerminal)){
        const began=Date.now(),end=Math.min(deadline,began+2000);
        while(Date.now()<end){
          const latest=tracker.snapshots.at(-1);
          if(latest && Date.parse(latest.at)>=exitObservedAt && !latest.processes.length)break;
          await delay(Math.min(100,end-Date.now()));
        }
        report.descendantExitGraceMs=Date.now()-began;
      }
      const t=await tracker.finish();
      const firstEmpty=t.complete&&t.residuals.length===0&&t.unownedScoped.length===0;
      await delay(250);
      const finalCensus=await census(workspace);
      if(!finalCensus.length||finalCensus.some(p=>typeof p.name!=="string"||typeof p.scoped!=="boolean"||!Number.isFinite(Date.parse(p.creationDate))))
        throw Error("FINAL_CENSUS_INVALID");
      const post=tracker.capture(finalCensus);
      const secondEmpty=post.length===0&&tracker.unownedScoped.length===0;
      const remaining=finalCensus.filter(p=>p.name.toLowerCase()==="agy.exe");
      report.globalAgyResiduals=remaining.length;
      report.cleanup=closed&&firstEmpty&&secondEmpty&&remaining.length===0;
      const terminated=(t.terminated||[]).map(p=>{
        const seen=t.observed.find(o=>o.pid===p.pid&&o.creationDate===p.creationDate);
        const current=cleanupIdentities.get(p.pid);
        return {pid:p.pid,parentPid:seen?.parentPid,name:seen?.name,creationDate:p.creationDate,
          censusIdentityMatch:sameProcess(seen,current),consolePath:current?.consolePath||null,...(current?.nodeProvenance?{nodeProvenance:current.nodeProvenance}:{})};
      });
      report.processTree={forced:terminated.length,terminated,firstEmpty,secondEmpty,observed:t.observed.length,
        residuals:t.residuals.length+post.length,unowned:t.unownedScoped.length+tracker.unownedScoped.length,errors:t.errors.length};
    }
    if(inspectNodeProvenance)report.observedNodes=await Promise.all(observedNodes.values());
    if(fatal&&!report.error)report.error=fatal;
    report.pass=Boolean(!report.error&&report.sessionClosed===true&&report.trustedTerminal&&report.cleanup&&report.toolEvents===0&&report.authEvents===0&&
      (report.exit?.code===0&&report.exit.signal===null||report.hostSigtermSent===true&&report.exit?.code===null&&report.exit.signal==="SIGTERM"));
  }
  const cleanCancel=report.sessionClosed===true&&report.cancelTerminal===true&&!report.error&&report.cleanup&&
    onlyVerifiedConsoleCleanup(report)&&!report.authEvents&&!report.toolEvents &&
    (report.exit?.code===0&&!report.exit.signal || report.hostSigtermSent===true&&report.exit?.signal==="SIGTERM");
  const status=report.pass&&onlyVerifiedConsoleCleanup(report)?"SUCCESS":cleanCancel?"CANCELLED":report.error==="SESSION_DEADLINE"?"TIMEOUT":"ERROR";
  return {status, output:status==="SUCCESS"?output:"", id:status==="SUCCESS"?id:null, report};
}

async function withSessionLease(callback) {
  const lease=net.createServer(socket=>socket.destroy());
  await new Promise((resolve,reject)=>{
    lease.once("error",reject);
    lease.listen({path:"\\\\.\\pipe\\oma-agy-text-"+sha(ROOT.toLowerCase()).slice(0,16),exclusive:true},resolve);
  });
  try {return await callback();} finally {await new Promise(resolve=>lease.close(resolve));}
}
module.exports={onlyVerifiedConsoleCleanup,executeTurn,withSessionLease,hasLoad,responsePiece,matchRestoredPrompt,validId};
