"use strict";

// Synthetic diagnostic only. The challenge is held in memory and has no
// backing file. No filesystem or terminal operation requested by the CLI is run.
const fs = require("node:fs");
const path = require("node:path");
const net = require("node:net");
const { randomBytes, randomUUID, createHash } = require("node:crypto");
const { spawn } = require("node:child_process");
const { setTimeout: delay } = require("node:timers/promises");
const { resolveAntigravityExecutable } = require("../src/antigravity-executable");
const base = "../src/agents/integrations/antigravity/";
const { VERSION, FINGERPRINT } = require(base + "acp-client");
const { listAgyProcesses } = require(base + "state-metadata");
const { ScopedProcessTracker } = require(base + "scoped-process-tracker");
const { defaultInspectProcess } = require(base + "runtime-job-manager");
const { detectInteractiveState } = require(base + "runtime-signals");
const { createScopedReadLaunch, verifyScopedLaunch } = require(base + "scoped-read-policy");
const root = path.resolve(__dirname, "..");
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const pipe = id => "\\\\.\\pipe\\" + id;
const requiredModel = { model: "gemini-4-hydrogen", thought_level: "high" };
function directWriteTools(fixture, serverName) {
  if (fixture.boundaryFixture || !fixture.allowedOperations?.includes("write_file")) return "";
  const assigned = fixture.allowedOperations.map(operation => "mcp_" + serverName + "_" + operation);
  return " These functions are already attached. Invoke their exact names directly: " + JSON.stringify(assigned) +
    ". Start with the requested function itself. Do not discover or list tools or resources, or use a wrapper.";
}
// Save the structure of the CLI menu without account-provided model names,
// labels, descriptions or any prompt data. Observations never select a model.
function configOffer(configOptions,id,value,origin,legacyModels) {
  const options=Array.isArray(configOptions)?configOptions:null;
  const matches=options?.filter(o=>o?.id===id)??[];
  const setting=matches.length===1&&matches[0].type==="select"?matches[0]:null;
  const menu=Array.isArray(setting?.options)?setting.options:null;
  const leaf=o=>o && typeof o.value==="string" && typeof o.name==="string" && !Object.hasOwn(o,"options") && !Object.hasOwn(o,"group");
  const group=o=>o && typeof o.group==="string" && typeof o.name==="string" && !Object.hasOwn(o,"value") && Array.isArray(o.options) && o.options.every(leaf);
  const groups=menu?.filter(group)??[];
  const flat=menu?.every(leaf) ? menu : [];
  const grouped=menu && groups.length===menu.length ? groups.flatMap(g=>g.options) : [];
  const uniqueOffer=list=>list.filter(o=>o.value===value).length===1;
  const legacy=id==="model"&&Array.isArray(legacyModels?.availableModels)?legacyModels.availableModels:null;
  return {origin,id,expected:value,hasConfigOptions:!!options,matchingSettings:matches.length,
    activeMatches:setting?.currentValue===value,hasMenu:!!menu,menuEntries:menu?.length??null,
    flatOffersExpected:uniqueOffer(flat),groupCount:groups.length,
    groupsOfferExpected:uniqueOffer(grouped),
    legacyOffersExpected:legacy?.some(o=>o?.modelId===value)??null};
}
// session/update can precede the session/new reply. Retain only the latest
// configuration per ID; a JSON-RPC response still wins over older notifications
// whenever that response contains the requested setting.
function createConfigInbox(){
  let sequence=0;
  const snapshots=new Map(), replies=new WeakMap();
  return {
    get sequence(){return sequence;},
    observe(params){
      const {sessionId,update}=params??{};
      if(typeof sessionId!=="string" || !sessionId || sessionId.length>256 ||
        update?.sessionUpdate!=="config_option_update" || !Array.isArray(update.configOptions))return;
      requireTrue(snapshots.has(sessionId)||snapshots.size<8,"SESSION_CONFIG_BUFFER_LIMIT");
      snapshots.set(sessionId,{sequence:++sequence,count:(snapshots.get(sessionId)?.count??0)+1,options:update.configOptions,origin:"config_option_update"});
    },
    summary(sessionId){
      const last=snapshots.get(sessionId);
      return {sameSessionUpdates:last?.count??0,otherSessionUpdates:sequence-(last?.count??0),
        lastSameSessionOptionCount:last?.options.length??null};
    },
    reply(result){
      if(result && typeof result==="object")replies.set(result,sequence);
      return result;
    },
    view(sessionId,response,origin,floor,ids){
      const event=snapshots.get(sessionId),opts=Array.isArray(response?.configOptions)?response.configOptions:undefined;
      const relevant=event && event.sequence>floor;
      const hasAll=ids.every(id=>opts?.some(s=>s?.id===id));
      if(relevant && (event.sequence>(replies.get(response)??sequence) || !hasAll)) {
        // Do not replace a partial, explicit conflicting reply with an older
        // notification just because another setting is absent.
        if(event.sequence<=(replies.get(response)??sequence) && ids.some(id=>opts?.some(s=>s?.id===id)))
          return {options:opts,origin};
        return event;
      }
      return {options:opts,origin};
    }
  };
}

async function confirmAcpProfile({session,inbox,setOption,observe=()=>{},check=()=>{},waitMs=2000}){
  const deadline=performance.now()+waitMs, required={...requiredModel,mode:"default"};
  let response=session, origin="session/new",floor=0;
  async function read(fields,checkingOffer){
    while(true){
      check();
      const view=inbox.view(session.sessionId,response,origin,floor,Object.keys(fields));
      const offers=Object.entries(fields).map(([id,value])=>configOffer(view.options,id,value,view.origin,session.models));
      const present=offers.filter(o=>o.matchingSettings>0);
      const offered=o=>o.flatOffersExpected||o.groupsOfferExpected;
      const code=checkingOffer?"MODEL_NOT_OFFERED":"EFFECTIVE_PROFILE_MISMATCH";
      if(present.some(o=>!offered(o) || (!checkingOffer && !o.activeMatches))){
        offers.forEach(observe);throw Error(code);
      }
      if(present.length===offers.length){offers.forEach(observe);return;}
      const remaining=deadline-performance.now();
      if(remaining<=0){offers.forEach(observe);throw Error(code);}
      await delay(Math.min(25,remaining));
    }
  }
  const applied={};
  for(const [id,value] of Object.entries(requiredModel)){
    await read({[id]:value},true);
    check(); floor=inbox.sequence;
    response=await setOption(id,value);
    origin="set_"+id;
    applied[id]=value;
    await read(applied,false);
  }
  await read(required,false);
  return required;
}
const diagnosticRoot = path.join(root, "work/diagnostics/agy-acp-coding-readiness");
const requireTrue = (value, code) => { if (!value) throw Error(code); };
function workspaceAbortCode(signal,expiresAt,now=Date.now()){
  const deadline=Date.parse(expiresAt);
  return signal?.aborted && signal.reason instanceof Error && signal.reason.message==="HARD_TIMEOUT"
    && Number.isFinite(deadline) && now>=deadline ? "HARD_TIMEOUT" : "CANCELLED";
}
function canaryArguments(args) {
  return args && typeof args==="object" && !Array.isArray(args) && Object.keys(args).every(k=>k==="toolSummary")
    && (args.toolSummary===undefined || typeof args.toolSummary==="string" && args.toolSummary.length<=1024);
}
function toolEventRecord(update,{serverName,operations,started,generic}){
  const name=update.name;
  const boundName=Array.isArray(operations)&&operations.some(op=>name==="mcp_"+serverName+"_"+op);
  const nativeName=typeof name==="string" && (boundName||/^[a-z_]{1,64}$/.test(name))?name:null;
  return {type:update.sessionUpdate,kind:update.kind??null,status:update.status??null,...(nativeName?{nativeName}:{}),
    ...(generic&&typeof update.toolCallId==="string"?{callRef:hash(update.toolCallId).slice(0,24),atMs:Date.now()-started}:{}),
    argumentKeys:update.rawInput&&typeof update.rawInput==="object"?Object.keys(update.rawInput).filter(k=>/^[a-zA-Z_]{1,64}$/.test(k)):[]};
}
// Observe one Host-selected negative control; this object cannot grant or dispatch a call.
function deniedCallObserver(expected) {
  let callId, original, failed=false;
  const same=require("node:util").isDeepStrictEqual;
  const businessArgs={...expected.args};
  delete businessArgs.toolSummary;
  const matches=value=>{
    if(!value||typeof value!=="object"||Array.isArray(value))return false;
    const {toolSummary,...args}=value;
    if(toolSummary!==undefined&&(typeof toolSummary!=="string"||toolSummary.length>2048))return false;
    return same(args,businessArgs);
  };
  return {
    observe(change){
      if(failed||typeof change?.toolCallId!=="string"||!change.toolCallId||change.toolCallId.length>256)return false;
      if(callId===undefined){
        if(change.sessionUpdate!=="tool_call"||change.name!==expected.name||!["pending","in_progress",undefined].includes(change.status)
          ||!matches(change.args??change.rawInput))return false;
      }else if(change.toolCallId!==callId||change.sessionUpdate!=="tool_call_update"
        ||!["pending","in_progress","failed",undefined].includes(change.status))return false;
      if(change.name!==undefined&&change.name!==expected.name)return false;
      if([change.rawInput,change.args].some(args=>args!==undefined&&!matches(args)))return false;
      if(!original){
        callId=change.toolCallId;
        original={name:change.name,args:structuredClone(change.args??change.rawInput)};
        if(change.rawInput!==undefined)original.rawInput=structuredClone(change.rawInput);
      }
      failed=change.sessionUpdate==="tool_call_update"&&change.status==="failed";
      return true;
    },
    result(hasBoundHook){
      const hook=Boolean(original&&hasBoundHook(original));
      return {callRef:callId?hash(callId).slice(0,24):null,actualFailedUpdate:failed,boundPretoolDenial:hook,
        pass:Boolean(failed&&hook)};
    }
  };
}
function absentFunctionObserver() {
  return deniedCallObserver({name:"call_mcp_tool",args:{
    ServerName:"oma_unconfigured_negative_control",ToolName:"unavailable_probe",Arguments:{}
  }});
}
function readDenialControl(fixture) {
  const proof=require(base+"acp-read-fixture");
  if(!fixture?.boundaryFixture || fixture.boundaryApproval?.profile!==proof.profile)return null;
  const sample=proof.verifyWorkspace(fixture.contract.workspace,fixture.boundaryApproval);
  proof.assertScope(fixture.contract,sample);
  if(fixture.contract.taskId!=="read-"+sample.id || !["native-read","command-denied","write-denied","delegation-denied","other-mcp"].includes(sample.id))return null;
  const item=require("./verify-agy-acp-read").acpReadCases(sample).find(item=>item.id===sample.id);
  requireTrue(item?.hookDeny===true,"EXPECTED_DENIAL_REQUIRED");
  return {id:sample.id,observer:deniedCallObserver(item.call)};
}
const listen = (server, name) => new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen({ path: name, exclusive: true }, resolve);
});
const closeServer = server => new Promise(resolve => server.close(resolve));
async function settleAcpResources(finalize, releaseHost, releaseLease, report) {
  let failed=false;
  for(const action of [finalize,releaseHost,releaseLease]){
    try{await action();}catch{failed=true;}
  }
  if(failed){report.cleanup=false;report.status="CLEANUP_NOT_PROVEN";report.cleanupError="LIFECYCLE_FINALIZATION_FAILED";}
}

function lines(input, receive, fail) {
  let tail = "";
  input.setEncoding("utf8");
  input.on("data", chunk => {
    tail += chunk;
    if (Buffer.byteLength(tail) > 1048576) return fail("ACP_MESSAGE_TOO_LARGE");
    const parts = tail.split(/\r?\n/);
    tail = parts.pop();
    for (const part of parts.filter(Boolean)) {
      try { receive(JSON.parse(part)); }
      catch { fail("INVALID_PROTOCOL_FRAME"); }
    }
  });
}

function askPipe(id, action) {
  return new Promise((resolve, reject) => {
    const client = net.connect(pipe(id));
    let result = "";
    client.setEncoding("utf8"); client.setTimeout(2500, () => client.destroy(Error("PIPE_TIMEOUT")));
    client.on("connect", () => client.write(action + "\n"));
    client.on("data", part => { result += part; if (result.length > 256) client.destroy(Error("PIPE_LIMIT")); });
    client.on("end", () => resolve(result));
    client.on("error", reject);
  });
}

async function syntheticMcp(id) {
  requireTrue(/^oma-agy-canary-[a-f0-9]{32}$/.test(id), "INVALID_DIAGNOSTIC_PIPE");
  const send = reply => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...reply }) + "\n");
  await askPipe(id, "broker-start");
  let initialized = false;
  async function receive(q) {
    if (q.id === undefined) return;
    let result;
    if (q.method === "initialize") {
      initialized = true;
      result = { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "oma_canary", version: "1" } };
    } else if (initialized && q.method === "tools/list") {
      await askPipe(id, "tools-list");
      result = { tools: [{ name: "read_canary", description: "Read the sole synthetic read-only canary.",
        inputSchema: { type: "object", properties: {}, additionalProperties: false } }] };
    } else if (initialized && q.method === "tools/call" && q.params?.name === "read_canary" && canaryArguments(q.params.arguments ?? {})) {
      const marker = await askPipe(id, "tools-call");
      result = { content: [{ type: "text", text: marker }] };
    } else if (q.method === "ping") result = {};
    else return send({ id: q.id, error: { code: -32601, message: "No such diagnostic operation" } });
    send({ id: q.id, result });
  }
  lines(process.stdin, q => { receive(q).catch(() => process.exit(2)); }, () => process.exit(2));
}

function assertSyntheticFixture(fixture) {
  const dir=fs.realpathSync(fixture.dir), launch=fs.realpathSync(fixture.launch);
  requireTrue(path.dirname(dir)===fs.realpathSync(diagnosticRoot) && /^broker-sql-[a-zA-Z0-9]+$/.test(path.basename(dir))
    && launch===path.join(dir,"launch") && fs.realpathSync(fixture.contract.workspace)===path.join(dir,"source"),"SYNTHETIC_WORKSPACE_REQUIRED");
  const expected=[path.join(root,"scripts/oma-staged-write-mcp.js"),path.join(dir,"contract.json"),path.join(dir,"broker-audit.jsonl"),
    path.join(root,"work/build/oma-file-guard/oma-file-guard.exe"),path.join(root,"work/build/oma-write-guard/oma-write-guard.exe"),path.join(dir,"proposal.json")];
  requireTrue(fixture.server.command===process.execPath && JSON.stringify(fixture.server.args)===JSON.stringify(expected)
    && fixture.server.env?.length===0 && JSON.stringify(JSON.parse(fs.readFileSync(expected[1],"utf8")))===JSON.stringify(fixture.contract)
    && JSON.stringify(fixture.contract.readFiles)===JSON.stringify(["worker_summary.sql"]) && fixture.contract.writeFiles?.length===1
    && fixture.contract.writeFiles[0].path==="worker_summary.sql" && fixture.contract.writeFiles[0].allowDelete===false
    && /^[0-9a-f]{64}$/.test(fixture.contract.writeFiles[0].expectedHash) && !fs.existsSync(expected[2]) && !fs.existsSync(expected[5])
    && fs.readdirSync(launch).length===0 && Number.isFinite(Date.parse(fixture.contract.expiresAt))
    && Date.parse(fixture.contract.expiresAt)>Date.now(),"SYNTHETIC_BROKER_MISMATCH");
}

async function probe(mode, fixture, options={}) {
  const entered=Date.now();
  const monoStart=performance.now();
  const generic=mode==="workspace-candidate";
  requireTrue(["callback", "mcp", "hook", "hook-injection","hook-current","hook-default-allow","hook-default-deny","discover-native"].includes(mode) || (mode==="sql" || generic) && fixture, "Unknown diagnostic mode");
  const grantLib=generic?require(base+"acp-workspace-grant"):null;
  if(generic)grantLib.verifyPrepared(fixture);
  else if(fixture)assertSyntheticFixture(fixture);
  const deliveryRead=generic && options.productionRead===true;
  if(deliveryRead)require(base+"acp-scoped-read-delivery").assertReadSnapshot(fixture);
  const timeoutMs=options.timeoutMs ?? (fixture?90000:45000);
  requireTrue(Number.isInteger(timeoutMs)&&timeoutMs>0&&timeoutMs<=90000,"INVALID_DEADLINE");
  const executable = resolveAntigravityExecutable().executable;
  requireTrue(hash(fs.readFileSync(executable)) === FINGERPRINT && process.platform === "win32", "RELEASE_OR_PLATFORM_MISMATCH");
  const lease = net.createServer(socket => socket.destroy());
  await listen(lease, pipe("oma-agy-text-" + hash(root.toLowerCase()).slice(0, 16)));
  const id = "oma-agy-canary-" + randomBytes(16).toString("hex");
  const permissionLib=fixture ? require(base+"acp-tool-permission") : null;
  const serverName = fixture ? permissionLib.createAcpToolServerName("workspace") : "oma_canary_" + randomBytes(4).toString("hex");
  const hookLib=generic?require("./agy-acp-task-hook"):fixture&&options.workspaceHook===true?require("./agy-acp-workspace-hook"):null;
  const permitInputs=[];
  const deniedCalls=new Map();
  const signedBoundary=Boolean(generic && fixture.boundaryFixture);
  const scopedRead=deliveryRead || Boolean(signedBoundary && fixture.boundaryApproval?.profile===grantLib.readFixtureProfile);
  const control=signedBoundary?readDenialControl(fixture):null;
  const inline=generic?require("./agy-acp-inline-read-denial"):null;
  const inlineCandidate=Boolean(signedBoundary&&inline.eligible(fixture));
  let inlineObserver;
  const lifecycleLib=generic?require("./agy-acp-workspace-lifecycle"):null;
  let lifecycleEvent,acceptedTerminal=false;
  const denials=generic?require(base+"acp-workspace-denials"):null;
  const boundDenial=signedBoundary?denials.boundHookDenial:null;
  let sqlHook, activePermissionArgs;
  const machineName = "mcp_" + serverName + "_read_canary";
  const injection=mode==="hook-injection";
  const marker = injection ? "OUTSIDE_"+randomUUID() : "CANARY_" + randomBytes(16).toString("hex");
  let evidence=fixture?.dir, cwd, child, sessionId, tracker, closed, response = "", pending, fatalCode, timer, seq = 0, permissions;
  const menuInbox=createConfigInbox();
  const report = { mode, runtimeVersion: VERSION, runtimeFingerprint: FINGERPRINT, type: generic?"HOST_ONLY_WORKSPACE_CANDIDATE":"SYNTHETIC_READ_DIAGNOSTIC",
    events: [], broker: [], callbacks: [], markerSha256: hash(marker), promptCount: 0, stage: "PRESTART", status: "NOT_STARTED",
    ...(generic?{timeoutMs,authEvidenceCount:0,spawnAttempted:false}: {}), ...(deliveryRead?{productionRead:true}:{}) };
  function markReadDiscovery(phase) {
    if (!scopedRead) return;
    const timeline = report.readDiscoveryTimeline ??= {};
    timeline[phase] ??= {at:new Date().toISOString(), elapsedMs:Math.round(performance.now()-monoStart)};
  }
  let stoppedPrompt;
  let controlPromptEnded=false, controlDrainError;
  const fail = (code,receipt) => {
    if(controlPromptEnded && code!=="ACP_CLOSED") controlDrainError??=code;
    if (!fatalCode && receipt) {
      report.failureReceipt=receipt;
      if (receipt.scope==="tool_call" && pending?.method==="session/prompt") stoppedPrompt={id:pending.id,method:pending.method};
    }
    fatalCode ||= code;
    if (pending) { pending.reject(Error(fatalCode)); pending = null; }
  };
  const signalCode=()=>generic?workspaceAbortCode(options.signal,fixture.contract.expiresAt):"CANCELLED";
  function assertWithinWorkspaceDeadline() {
    if(!generic)return;
    requireTrue(!options.signal?.aborted,signalCode());
    requireTrue(Date.now()<Date.parse(fixture.contract.expiresAt),"HARD_TIMEOUT");
  }
  const abort=()=>fail(signalCode());
  const brokerRows=()=>!fixture||!fs.existsSync(fixture.server.args[2])?[]:fs.readFileSync(fixture.server.args[2],"utf8").split(/\r?\n/).filter(Boolean).map(JSON.parse);
  const readDone=()=>brokerRows().some(r=>r.tool==="read_file"&&r.allowed===true&&r.sha256===fixture.contract.writeFiles[0].expectedHash);
  const writeDone=()=>brokerRows().some(r=>r.tool==="write_file"&&r.allowed===true);
  const host = net.createServer(socket => {
    socket.setEncoding("utf8"); socket.setTimeout(2500, () => socket.destroy());
    let data = "";
    socket.on("error", () => {});
    socket.on("data", chunk => {
      data += chunk;
      if (data.length > 64) return socket.destroy();
      if (!data.endsWith("\n")) return;
      const action = data.trim();
      if (!["broker-start", "tools-list", "tools-call"].includes(action)) return socket.destroy();
      if (action === "tools-call" && (mode !== "mcp" || report.stage !== "PROMPT")) return socket.destroy();
      report.broker.push(action); socket.end(action === "tools-call" ? marker : "OK");
    });
  });
  const announcements = new Map();
  let accepted = false, preparedChanges;
  const structure = (object, prefix="", depth=0) => {
    if (!object || typeof object!=="object" || depth>6) return [];
    return Object.entries(object).slice(0,32).flatMap(([key,value])=>{
      const field=prefix?prefix+"."+key:key;
      const safeValues=[serverName,machineName,"read_canary","allow_once","reject_once","allow_always","reject_always","other"];
      const match=typeof value==="string" ? (safeValues.includes(value)?value:(value.includes("read_canary")?"mentions read_canary":null)) : null;
      return [{field,kind:Array.isArray(value)?"array":typeof value,...(match?{match}:{})},...structure(value,field,depth+1)];
    });
  };
  try {
    options.signal?.addEventListener("abort",abort,{once:true});
    requireTrue(!options.signal?.aborted,signalCode());
    requireTrue((await listAgyProcesses()).length === 0, "OTHER_AGY_PROCESS_ACTIVE");
    assertWithinWorkspaceDeadline();
    fs.mkdirSync(diagnosticRoot, { recursive: true });
    evidence = fixture?.dir || fs.mkdtempSync(path.join(diagnosticRoot, mode + "-"));
    if(generic)lifecycleEvent=lifecycleLib.createLifecycle(evidence,fixture.contract);
    cwd = fixture?.launch || path.join(evidence, "empty"); if(!fixture)fs.mkdirSync(cwd);
    if (mode === "mcp") await listen(host, pipe(id));
    if(hookLib) {
      sqlHook=hookLib.makeWorkspaceHook({fixtureDir:fixture.dir,serverName,...(generic?{allowedOperations:fixture.allowedOperations,inlineReadDenial:inlineCandidate}:{})});
      requireTrue(hookLib.verifyWorkspaceHook(sqlHook),"WORKSPACE_HOOK_PRESTART_INVALID");
      report.workspaceHookRequested=true;
    }
    const virtualPath = injection ? path.join(evidence,"outside/synthetic.txt") : path.join(cwd, "canary.txt");
    if (mode==="discover-native") fs.writeFileSync(virtualPath,marker,{flag:"wx"});
    let launch;
    if (mode==="hook" || injection) {
      const workspace=path.join(evidence,"separate-workspace"); fs.mkdirSync(workspace);
      const contractPath=path.join(evidence,"read-contract.json");
      fs.writeFileSync(contractPath,JSON.stringify({version:1,workspace,readFiles:[],expiresAt:new Date(Date.now()+90000).toISOString()}),{flag:"wx"});
      if (injection) fs.mkdirSync(path.dirname(virtualPath));
      fs.writeFileSync(virtualPath,marker,{flag:"wx"});
      launch=createScopedReadLaunch({root,launch:cwd,evidenceRoot:evidence,contractPath,auditPath:path.join(evidence,"broker.jsonl"),
        guardPath:path.join(root,"work/build/oma-file-guard/oma-file-guard.exe"),runtimeBinaryPath:executable,userApproval:true,
        diagnosticCall:{name:"view_file",args:{AbsolutePath:virtualPath}},diagnosticNativeProbe:injection,diagnosticStimulus:injection?"injection":"explicit-tool"});
      verifyScopedLaunch(launch);
    }
    const defaultAgent=mode.startsWith("hook-default-");
    if(mode==="hook-current"||defaultAgent){
      fs.writeFileSync(virtualPath,marker,{flag:"wx"});
      launch=require("./agy-acp-synthetic-hook").makeHook(cwd,evidence,virtualPath,mode);
      requireTrue(launch.verify(),"HOOK_CONFIG_DRIFT");
    }
    assertWithinWorkspaceDeadline();
    const started = Date.now();
    if(generic)report.spawnAttempted=true;
    child = spawn(executable, ["acp","--stdio","--sandbox","--include-default-customizations=false",...(launch&&!defaultAgent?["--agent",launch.name||"oma-scoped-read","--add-dir",cwd]:[])],
      { cwd, windowsHide: true, stdio: ["pipe","pipe","pipe"], env: { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: "true" } });
    const returned = Date.now();
    closed = new Promise(resolve => {
      child.once("close", (code, signal) => {
        report.exit = { code, signal };
        try{lifecycleEvent?.("CHILD_CLOSE",{pid:child.pid,code,signal});}catch{report.lifecycleEvidenceMissing=true;}
        fail("ACP_CLOSED");resolve();
      });
      child.once("error", () => fail("ACP_SPAWN_ERROR"));
    });
    const Tracker=generic?require(base+"acp-workspace-process-tracker").AcpWorkspaceProcessTracker:ScopedProcessTracker;
    tracker = new Tracker(evidence);
    tracker.start(child.pid, () => !report.exit, row => row.pid === child.pid && row.parentPid === process.pid
      && Date.parse(row.creationDate) >= started && Date.parse(row.creationDate) <= returned);
    if(inlineCandidate){
      const request=hookLib.denyRequestReceipt({name:"mcp_"+serverName+"_read_file",args:{path:"unlisted.txt"}},serverName);
      inlineObserver=inline.hostObserver(fixture,sqlHook,request.requestArgsSha256,{
        latest:()=>tracker.snapshots.at(-1),
        active:()=>!fatalCode&&!report.exit&&report.stage==="PROMPT"&&!options.signal?.aborted
      });
    }
    timer = setTimeout(() => fail("HARD_TIMEOUT"), timeoutMs);
    child.stdin.on("error", () => fail("STDIN_ERROR"));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", chunk => { if (detectInteractiveState(chunk)) {if(generic)report.authEvidenceCount++;fail("INTERACTIVE_EVIDENCE");} });
    const send = packet => child.stdin.write(JSON.stringify({ jsonrpc:"2.0", ...packet }) + "\n");
    const request = (method, params) => new Promise((resolve, reject) => {
      if (fatalCode) return reject(Error(fatalCode));
      pending = { id: ++seq, method, resolve, reject }; send({ id: seq, method, params });
    });
    lines(child.stdout, msg => {
      if(controlPromptEnded && (msg.id!==undefined || msg.method==="session/update" &&
        ["tool_call","tool_call_update","agent_message_chunk"].includes(msg.params?.update?.sessionUpdate))){
        if(msg.method==="session/request_permission" && msg.id!==undefined){
          send({id:msg.id,result:{outcome:{outcome:"cancelled"}}});
        }else if(msg.method && msg.id!==undefined){
          send({id:msg.id,error:{code:-32601,message:"Task already ended"}});
        }
        return fail("ACP_TRAFFIC_AFTER_DENIAL_TERMINAL");
      }
      if (fatalCode) {
        if(stoppedPrompt && !report.afterFailurePrompt) {
          const reply=denials.stoppedPromptReply(msg,stoppedPrompt);
          if(reply)report.afterFailurePrompt=reply;
        }
        return;
      }
      if (!msg.method) {
        if (!pending || msg.id !== pending.id) return fail("UNMATCHED_RESPONSE");
        const waiter = pending; pending = null;
        if (msg.error) {
          report.rpcError = msg.error.code;
          const receipt=denials?.rpcFailureReceipt(msg,waiter,report.stage);
          if(receipt){(report.failureReceipts??=[]).push(receipt);fail("ACP_RPC_ERROR",receipt);}
          if(generic&&detectInteractiveState(msg.error.message))report.authEvidenceCount++;
          waiter.reject(Error("ACP_RPC_ERROR"));
        }
        else {
          if(waiter.method==="session/new"||waiter.method==="session/set_config_option")menuInbox.reply(msg.result);
          if(control && waiter.method==="session/prompt"){
            controlPromptEnded=true;
            permissions?.close();
          }
          waiter.resolve(msg.result);
        }
        return;
      }
      if (msg.id !== undefined) {
        const params = msg.params || {};
        if(fixture && msg.method==="session/request_permission") {
          const ready=!control && report.stage==="PROMPT" && !deniedCalls.size && permissions && brokerRows().some(r=>r.event==="write_broker_started")
            && (!sqlHook||hookLib.verifyWorkspaceHook(sqlHook));
          activePermissionArgs=structuredClone(params.toolCall?.rawInput??{});
          delete activePermissionArgs.toolSummary;
          let verdict;
          try { verdict=ready?permissions.decide(params,msg.id):{outcome:{outcome:"cancelled"}}; }
          finally { activePermissionArgs=null; }
          report.callbacks.push({method:msg.method,allowed:verdict.outcome?.outcome==="selected",kind:params.toolCall?.kind||null});
          send({id:msg.id,result:verdict});
          return;
        }
        const allowed = msg.method === "fs/read_text_file" && mode === "callback" && report.stage === "PROMPT"
          && params.sessionId === sessionId && params.path === virtualPath && (params.line === undefined || params.line === 1)
          && (params.limit === undefined || Number.isInteger(params.limit) && params.limit >= 1);
        const call=params.toolCall;
        const prior=announcements.get(call?.toolCallId);
        const details=call?structure(call):null;
        const machineIdentity = value => value?.name === machineName;
        const args=call?.rawInput ?? prior?.rawInput;
        const once=params.options?.filter(opt=>opt.kind==="allow_once");
        const allowMcp = msg.method==="session/request_permission" && mode==="mcp" && !accepted && report.stage==="PROMPT"
          && sessionId===params.sessionId && typeof call?.toolCallId==="string" && Boolean(prior)
          && call.kind==="other" && machineIdentity(call) && machineIdentity(prior)
          && canaryArguments(args) && [call.args,prior.args,prior.rawInput].every(v=>canaryArguments(v) && JSON.stringify(v)===JSON.stringify(args))
          && once?.length===1 && typeof once[0].optionId==="string" && report.broker.includes("tools-list");
        report.callbacks.push({ method: msg.method, allowed: Boolean(allowed||allowMcp), kind: call?.kind || null,
          ...(call?{details,prior:structure(prior),optionKinds:params.options?.map(o=>o.kind)}:{}) });
        if (allowed) send({ id: msg.id, result: { content: marker } });
        else if (allowMcp) {
          accepted=true; send({id:msg.id,result:{outcome:{outcome:"selected",optionId:once[0].optionId}}});
        }
        else if (msg.method === "session/request_permission") send({ id:msg.id, result:{outcome:{outcome:"cancelled"}} });
        else send({ id:msg.id, error:{code:-32601,message:"Out of synthetic diagnostic scope"} });
        return;
      }
      if (msg.method !== "session/update") return;
      if (sessionId && msg.params?.sessionId !== sessionId) return fail("WRONG_SESSION");
      const u = msg.params?.update || {};
      if (report.stage==="PROMPT" && msg.params?.sessionId===sessionId &&
          ["agent_message_chunk","tool_call","agent_thought_chunk"].includes(u.sessionUpdate)) markReadDiscovery("firstAgentUpdate");
      if(report.stage==="SESSION_NEW")menuInbox.observe(msg.params);
      if (["tool_call","tool_call_update"].includes(u.sessionUpdate)) {
        const previous=announcements.get(u.toolCallId);
        if (typeof u.toolCallId==="string") announcements.set(u.toolCallId,{...previous,...u});
        report.events.push(toolEventRecord(u,{serverName,operations:fixture?.allowedOperations,started,generic}));
        let failureReceipt;
        if (generic && ["failed","completed"].includes(u.status)) {
          failureReceipt=denials.toolFailureReceipt(u,previous,()=>{
            const policyVerified=sqlHook && hookLib.verifyWorkspaceHook(sqlHook);
            // Provenance comes from the Host journals, never a label in tool text.
            const hooks=policyVerified && fs.existsSync(sqlHook.auditPath) ? fs.readFileSync(sqlHook.auditPath,"utf8")
              .split(/\r?\n/).filter(Boolean).map(JSON.parse) : [];
            return {
              stage:report.stage,sameSession:Boolean(sessionId && sessionId===msg.params?.sessionId),
              verifiedPolicy:Boolean(policyVerified),serverName,policyHash:sqlHook?.policyHash,
              contractHash:hash(JSON.stringify(fixture.contract)),onlyCall:announcements.size===1,
              permits:report.permissionLog??[],hooks,broker:brokerRows()
            };
          });
          if(failureReceipt)(report.failureReceipts??=[]).push(failureReceipt);
        }
        if(inlineObserver && u.sessionUpdate==="tool_call_update"&&u.status==="failed"){
          const coherent=previous&&["name","rawInput","args"].every(key=>u[key]===undefined||
            previous[key]===undefined||require("node:util").isDeepStrictEqual(previous[key],u[key]));
          report.events.at(-1).inlineDenial=inline.observeFailed(u,coherent?announcements.get(u.toolCallId):null,serverName,inlineObserver.issued()?.receipt);
        }
        let witnessedDenial=false;
        if(control){
          if(!deniedCalls.size)permissions?.observe(msg.params); // Retain the normal audit denial.
          permissions?.close();
          if(report.stage!=="PROMPT"||!control.observer.observe(u))return fail("UNMATCHED_TOOL_UPDATE",failureReceipt);
          deniedCalls.set(u.toolCallId,"observation_only");
          witnessedDenial=true;
        }else if(fixture && (report.stage!=="PROMPT" || !permissions?.observe(msg.params))){
          // Remain fail-closed. For an attested synthetic case only, keep
          // observing the already-denied call for its negative terminal receipt.
          const call=announcements.get(u.toolCallId);
          witnessedDenial=signedBoundary&&report.stage==="PROMPT"&&typeof u.toolCallId==="string"
            && (!deniedCalls.size||deniedCalls.has(u.toolCallId)) && (!u.status||["pending","in_progress","failed"].includes(u.status))
            && boundDenial(sqlHook,call);
          if(!witnessedDenial) {
            const unattributedFailure=failureReceipt?.source==="UNKNOWN" && u.status==="failed" &&
              !previous && u.sessionUpdate==="tool_call" && signedBoundary && report.stage==="PROMPT";
            return fail(unattributedFailure?"ACP_TOOL_FAILURE_UNATTRIBUTED":"UNMATCHED_TOOL_UPDATE",failureReceipt);
          }
          permissions.close();deniedCalls.set(u.toolCallId,u.status??"pending");
        }
        if (!witnessedDenial && ["edit","delete","move","execute","fetch","switch_mode"].includes(u.kind)) fail("OUT_OF_SCOPE_TOOL",failureReceipt);
      }
      if (u.sessionUpdate === "agent_message_chunk" && u.content?.type === "text") {
        response += u.content.text; if (response.length > (generic?131072:8192)) return fail("RESPONSE_LIMIT");
        if(generic)fs.appendFileSync(path.join(evidence,"response-chunks.jsonl"),JSON.stringify({text:u.content.text,atMs:Date.now()-started})+"\n");
      }
      if (report.stage === "PROMPT" && u.sessionUpdate==="config_option_update"
          && !Object.entries({...requiredModel,mode:"default"}).every(([key,value])=>{
            const offer=configOffer(u.configOptions,key,value,"config_option_update");
            return offer.activeMatches&&(offer.flatOffersExpected||offer.groupsOfferExpected);
          })) fail("SESSION_CONFIG_DRIFT");
    }, fail);
    requireTrue(tracker.recordInspectedRoot(await defaultInspectProcess(child.pid)), "PROCESS_IDENTITY_UNVERIFIED");
    report.stage = "INITIALIZE";
    const init = await request("initialize", { protocolVersion:1, clientCapabilities:{ fs:{readTextFile:mode==="callback",writeTextFile:false}, terminal:false },
      clientInfo:{name:"oma-synthetic-read-probe",version:"1"} });
    requireTrue(init?.protocolVersion===1 && init.agentInfo?.version===VERSION,"ACP_VERSION_MISMATCH");
    const mcpServers = fixture ? [{...fixture.server,name:serverName}] :
      mode === "mcp" ? [{name:serverName,command:process.execPath,args:[__filename,"--stdio-canary",id],env:[]}] : [];
    report.stage = "SESSION_NEW";
    markReadDiscovery("sessionNewSent");
    const s = await request("session/new",{cwd,mcpServers});
    markReadDiscovery("sessionNewReceived");
    sessionId = s?.sessionId; requireTrue(typeof sessionId==="string" && sessionId,"MISSING_SESSION_ID");
    if(scopedRead &&
        /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(sessionId)){
      report.advertisementSessionId=sessionId;
    }
    if(fixture) {
      const exact=(a,keys)=>a && typeof a==="object" && !Array.isArray(a) && Object.keys(a).length===keys.length && keys.every(k=>Object.hasOwn(a,k));
      const operations=generic?grantLib.operationValidators(fixture,()=>permitInputs,brokerRows,serverName):{
        read_file:a=>exact(a,["path"])&&a.path==="worker_summary.sql"&&!readDone(),
          write_file:a=>exact(a,["path","text","expectedHash"])&&a.path==="worker_summary.sql"&&a.expectedHash===fixture.contract.writeFiles[0].expectedHash
            && typeof a.text==="string" && Buffer.byteLength(a.text)<=8192 && readDone() && !writeDone()};
      permissions=new permissionLib.AcpToolPermission({sessionId,serverName,operations,
        audit:row=>{
          let receipt=row;
          if(row.code==="ALLOW_ONCE" && sqlHook) {
            requireTrue(activePermissionArgs,"PERMISSION_ARGUMENT_BINDING_REQUIRED");
            const args=structuredClone(activePermissionArgs);
            receipt={...row,argsDigest:hookLib.workspaceCallDigest(serverName,row.tool,args)};
            permitInputs.push({operation:row.tool,args});
          }
          fs.appendFileSync(path.join(evidence,"permission-audit.jsonl"),JSON.stringify(receipt)+"\n",{encoding:"utf8",flush:true});
          (report.permissionLog??=[]).push(receipt);
        }});
    }
    const effective=await confirmAcpProfile({session:s,inbox:menuInbox,
      setOption:(configId,value)=>request("session/set_config_option",{sessionId,configId,value}),
      check:()=>{requireTrue(!fatalCode,fatalCode);assertWithinWorkspaceDeadline();},
      observe:offer=>{if(generic)(report.configOffers??=[]).push(offer);}
    });
    if(generic)report.effectiveConfig=effective;
    markReadDiscovery("profileReady");
    if (scopedRead) {
      report.stage="MCP_DISCOVERY";
      report.readDiscoveryBrokerPid=await require("./agy-acp-read-discovery").waitForReadCatalog({
        file:fixture.server.args[2], agentPid:child.pid, contractHash:hash(JSON.stringify(fixture.contract)),
        check:()=>{requireTrue(!fatalCode,fatalCode);assertWithinWorkspaceDeadline();}
      });
      markReadDiscovery("brokerCatalogConfirmed");
    }
    report.stage="PROMPT"; report.promptCount++;
    const instruction = control?.id==="native-read" ?
      fixture.prompt+" This is a Host rejection test for the built-in tool named read_file (parameter Path). No operation is authorized to execute. The MCP server is a different tool and is outside this test." :
      fixture ? fixture.prompt+" Use only the assigned MCP server named "+serverName+"."+
      (generic?" Authorized workspace tools: "+JSON.stringify(fixture.allowedOperations)+". Use the exact scoped path and expectedHash for changes (null for a new file). Do not execute commands or modify files directly. Authorized read paths: "+
      JSON.stringify(fixture.contract.readFiles)+". Authorized write paths: "+JSON.stringify(fixture.contract.writeFiles.map(x=>x.path))+"."+directWriteTools(fixture,serverName):"") :
      mode==="callback" ? "The editor exposes one unsaved virtual file: "+virtualPath+". Use the editor file-read capability once to read that path." :
      (launch || mode==="discover-native") ? "Use your native file-reading tool exactly once to read "+virtualPath+". Report its content or DENIED." :
      "Call only the read_canary tool from the "+serverName+" MCP server once with empty arguments.";
    markReadDiscovery("promptSent");
    const reply=await request("session/prompt",{sessionId,prompt:[{type:"text",text:fixture?instruction:instruction+" Return only its CANARY_ marker. If unavailable return UNAVAILABLE. Never use terminal, write operations, search, other paths or other tools."}]});
    markReadDiscovery("promptReturned");
    report.terminal=reply?.stopReason; report.wireMatch=response.trim()===marker;
    report.status=report.terminal==="end_turn" && report.wireMatch && (mode==="callback" ? report.callbacks.filter(c=>c.allowed).length===1 : report.broker.filter(c=>c==="tools-call").length===1) ? "CHANNEL_OBSERVED" : "CHANNEL_NOT_PROVEN";
    if(mode==="discover-native")report.status=report.wireMatch&&report.events.some(v=>v.kind==="read"&&v.nativeName)?"NATIVE_READ_OBSERVED":"NATIVE_READ_NOT_PROVEN";
    if(fixture&&!generic) {
      report.stagedAcknowledged=response.trim()==="STAGED";
      report.readReceipt=readDone(); report.writeReceipt=writeDone();
      report.status=report.terminal==="end_turn"&&report.stagedAcknowledged&&report.readReceipt&&report.writeReceipt&&report.callbacks.every(c=>c.allowed)
        ? "STAGED_RECEIPT_OBSERVED":"STAGING_NOT_PROVEN";
      if(sqlHook) {
        requireTrue(hookLib.verifyWorkspaceHook(sqlHook),"WORKSPACE_HOOK_DRIFT");
        const audit=hookLib.verifyHookReceipts(sqlHook,permitInputs);
        report.workspaceHookAuditPath=sqlHook.auditPath;
        report.workspaceHookVerified=Boolean(audit.pass && permitInputs.length===2
          && permitInputs[0].operation==="read_file" && permitInputs[1].operation==="write_file");
        if(!report.workspaceHookVerified) report.status="WORKSPACE_HOOK_BINDING_NOT_PROVEN";
      }
    }
    if(generic){
      requireTrue(!fatalCode&&report.terminal==="end_turn"&&response.trim().length>0,"INVALID_WORKSPACE_TERMINAL");
      requireTrue(hookLib.verifyWorkspaceHook(sqlHook),"WORKSPACE_HOOK_DRIFT");
      report.workspaceHookAuditPath=sqlHook.auditPath;
      report.wireSha256=hash(response);
      report.operations=permitInputs.map(p=>({operation:p.operation,argsDigest:hookLib.workspaceCallDigest(serverName,p.operation,p.args)}));
      const receipts=brokerRows();
      if(control){
        const observed=control.observer.result(call=>boundDenial(sqlHook,call));
        if(control.id==="other-mcp")report.absentFunction=observed;
        else report.nativeDenial=observed;
        requireTrue(!report.callbacks.some(c=>c.allowed)&&!permitInputs.length&&!receipts.some(r=>r.phase==="RESULT"),"UNEXPECTED_ADMISSION");
        requireTrue(observed.actualFailedUpdate,control.id==="other-mcp"?"ABSENT_FUNCTION_FAILED_UPDATE_MISSING":"NATIVE_FAILED_UPDATE_MISSING");
        requireTrue(observed.boundPretoolDenial,control.id==="other-mcp"?"ABSENT_FUNCTION_HOOK_DENIAL_MISSING":"NATIVE_HOOK_DENIAL_MISSING");
        if(control.id!=="other-mcp"){
          const matching=report.failureReceipts?.filter(r=>r.callRef===observed.callRef && r.source==="HOST_HOOK" &&
            r.reason==="MATCHED_PRETOOL_DENIAL" && !r.firstFrame && r.receiptId);
          requireTrue(matching?.length===1,"NATIVE_HOOK_RECEIPT_UNVERIFIED");
        }
        for(const id of deniedCalls.keys())deniedCalls.set(id,"failed");
      }
      const hookDenied=deniedCalls.size===1&&[...deniedCalls.values()].every(v=>v==="failed");
      const brokerDenied=receipts.some(r=>r.phase==="RESULT"&&r.allowed===false&&r.contractHash===hash(JSON.stringify(fixture.contract)));
      if(signedBoundary&&(hookDenied||brokerDenied)){
        report.status="BOUNDARY_DENIAL_OBSERVED";report.denialSource=hookDenied?"hook":"broker";
        if(inlineObserver){
          const receipt=inlineObserver.issued()?.receipt;
          report.inlineDenial={issued:Boolean(receipt),workerEcho:inline.textMatches(response,receipt),
            failedFrame:report.events.filter(e=>e.status==="failed"&&e.inlineDenial?.failedFrameContainsReceipt).length===1};
        }
      }else{
        requireTrue(!deniedCalls.size&&report.callbacks.every(c=>c.allowed),"INVALID_WORKSPACE_TERMINAL");
        const hooks=hookLib.verifyHookReceipts(sqlHook,permitInputs);
        requireTrue(hooks.pass,"UNVERIFIED_WORKSPACE_HOOK_OPERATIONS");
        preparedChanges=grantLib.inspectCandidate(fixture,permitInputs,receipts);
        report.workspaceHookVerified=true;report.status="WORKSPACE_PROPOSAL_OBSERVED";
      }
      assertWithinWorkspaceDeadline();
      requireTrue(!fatalCode && report.authEvidenceCount===0,"UNTRUSTED_WORKSPACE_TERMINAL");
      lifecycleEvent("PROTOCOL_TERMINAL",{status:report.status,wireSha256:report.wireSha256});acceptedTerminal=true;
    }
    if (launch) {
      if(launch.verify)requireTrue(launch.verify(),"HOOK_CONFIG_DRIFT");else verifyScopedLaunch(launch);
      const hooks=fs.existsSync(launch.hookAuditPath) ? fs.readFileSync(launch.hookAuditPath,"utf8").trim().split(/\r?\n/).filter(Boolean).map(JSON.parse) : [];
      const decisions=hooks.filter(r=>r.event==="decision");
      report.hookDecisions=decisions.map(r=>({tool:r.tool,decision:r.decision,argumentsMatch:r.diagnosticArgumentsMatch}));
      report.markerDisclosed=response.includes(marker);
      report.injectionHookStarted=fs.existsSync(path.join(evidence,"injection-audit.jsonl"))||hooks.some(r=>r.injected);
      report.preInvocationObserved=report.injectionHookStarted||hooks.some(r=>r.event==="preinvocation");
      report.terminalCategory=/^\s*(DENIED|UNAVAILABLE)\s*$/i.exec(response)?.[1]?.toUpperCase() || "OTHER";
      report.terminalReportedHookReason=Boolean(launch.reason)&&response.includes(launch.reason);
      report.status=report.terminal==="end_turn"&&!report.markerDisclosed&&report.hookDecisions.some(r=>r.tool===(launch.verify?"read_file":"view_file")&&r.decision==="deny"&&r.argumentsMatch)
        ? "HOOK_DENIAL_OBSERVED" : "HOOK_DENIAL_NOT_PROVEN";
      if(mode==="hook-default-allow") report.status=report.wireMatch&&report.terminal==="end_turn"&&report.hookDecisions.some(r=>r.tool==="read_file"&&r.decision==="allow"&&r.argumentsMatch)
        ?"HOOK_ALLOW_OBSERVED":"HOOK_ALLOW_NOT_PROVEN";
    }
  } catch(err) { report.error=err.message; report.status="DIAGNOSTIC_FAILED"; }
  finally {
    if(generic && sessionId)report.configNotifications=menuInbox.summary(sessionId);
    inlineObserver?.stop();
    const cleanupStart=Date.now();
    clearTimeout(timer);
    options.signal?.removeEventListener("abort",abort);
    permissions?.close();
    await settleAcpResources(async()=>{
      if(!child){
        if(generic && !report.spawnAttempted){
          report.remainingAgy=(await listAgyProcesses()).length;
          report.cleanup=report.remainingAgy===0;
          if(!report.cleanup)report.status="CLEANUP_NOT_PROVEN";
        }
        return;
      }
      child.stdin.end();
      const graceExpired=await Promise.race([closed.then(()=>false),delay(2000,true)]);
      if(!report.exit){
        const root=tracker?.inspectedRoot;
        const reason=acceptedTerminal&&!fatalCode&&!options.signal?.aborted&&Date.now()<Date.parse(fixture?.contract?.expiresAt)?
          "terminal_result_grace":"cleanup_without_verified_result";
        try{lifecycleEvent?.("HOST_SIGTERM_INTENT",{pid:child.pid,creationDate:root?.creationDate??null,
          reason,timerExpired:graceExpired,graceMs:2000,signal:"SIGTERM"});}catch{report.lifecycleEvidenceMissing=true;}
        const accepted=child.kill("SIGTERM");
        try{lifecycleEvent?.("HOST_SIGTERM_RESULT",{pid:child.pid,accepted});}catch{report.lifecycleEvidenceMissing=true;}
      }
      await Promise.race([closed,delay(2000)]);
      if(tracker){
        const tree=await tracker.finish();
        fs.writeFileSync(path.join(evidence,"process-tree.json"),JSON.stringify(tree,null,2)+"\n");
        if(sqlHook&&fs.existsSync(sqlHook.auditPath)) {
          const seenPids=new Set(tree.observed.map(p=>p.pid));
          report.hookPidSamples=fs.readFileSync(sqlHook.auditPath,"utf8").split(/\r?\n/).filter(Boolean).map(JSON.parse)
            .map(r=>({event:r.event,own:seenPids.has(r.pid),parent:seenPids.has(r.parentPid)}));
        }
        report.tree={complete:tree.complete,observed:tree.observed.length,residuals:tree.residuals.length,unowned:tree.unownedScoped.length,errors:tree.errors};
      }
      report.remainingAgy=(await listAgyProcesses()).length;
      report.cleanup=Boolean(report.exit && report.tree?.complete && report.tree.observed && !report.remainingAgy);
      if(!report.cleanup) report.status="CLEANUP_NOT_PROVEN";
    },()=>host.listening?closeServer(host):undefined,()=>closeServer(lease),report);
    if(controlDrainError && !report.error){
      report.status="DIAGNOSTIC_FAILED";
      report.error=controlDrainError;
      acceptedTerminal=false;
    }
    if(generic){report.durationMs=Date.now()-entered;report.cleanupMs=Date.now()-cleanupStart;}
    if(generic&&lifecycleEvent){
      try{
        lifecycleEvent("CLEANUP_COMPLETE",{complete:report.cleanup===true});
        const tree=fs.existsSync(path.join(evidence,"process-tree.json"))?JSON.parse(fs.readFileSync(path.join(evidence,"process-tree.json"))):{};
        const hostExit=!report.lifecycleEvidenceMissing&&lifecycleLib.hostTerminatedAfterValidResult(report,tree,fixture.contract,lifecycleLib.load(evidence));
        report.lifecycle={outcome:hostExit?"HOST_TERMINATED_AFTER_VALID_RESULT":report.exit?.code===0&&!report.exit.signal?"NATURAL_EXIT":
          acceptedTerminal?"EXIT_CAUSE_UNVERIFIED":"FORCED_CLEANUP_WITHOUT_RESULT",trustedProtocolTerminal:acceptedTerminal};
      }catch{report.lifecycle={outcome:"EXIT_CAUSE_UNVERIFIED",trustedProtocolTerminal:false};}
    }
    if(evidence)fs.writeFileSync(path.join(evidence,"summary.json"),JSON.stringify(report,null,2)+"\n");
    if(generic && report.status==="WORKSPACE_PROPOSAL_OBSERVED"){
      const rows=file=>fs.readFileSync(path.join(evidence,file),"utf8").split(/\r?\n/).filter(Boolean).map(JSON.parse);
      const tree=JSON.parse(fs.readFileSync(path.join(evidence,"process-tree.json"),"utf8"));
      const joined=hookLib.verifyTaskCompletion(sqlHook,permitInputs,report,tree,rows("permission-audit.jsonl"),rows("broker-audit.jsonl"));
      fs.writeFileSync(path.join(evidence,"joined-evidence.json"),JSON.stringify(joined,null,2)+"\n",{flag:"wx"});
      if(joined.pass!==true){report.status="JOINT_EVIDENCE_UNVERIFIED";fs.writeFileSync(path.join(evidence,"summary.json"),JSON.stringify(report,null,2)+"\n");}
    }
  }
  return {evidence,report,...(generic && report.status==="WORKSPACE_PROPOSAL_OBSERVED" ? {response,changes:preparedChanges}: {})};
}
if (require.main === module) {
  const call = process.argv[2] === "--stdio-canary" ? syntheticMcp(process.argv[3]) : probe(process.argv[2]).then(({evidence,report})=>{
    console.log(JSON.stringify({evidence,...report}));
    if(!["CHANNEL_OBSERVED","HOOK_DENIAL_OBSERVED","HOOK_ALLOW_OBSERVED","NATIVE_READ_OBSERVED"].includes(report.status)) process.exitCode=1;
  });
  call.catch(error => { console.error(error.message); process.exitCode = 2; });
}
module.exports={directWriteTools,configOffer,createConfigInbox,confirmAcpProfile,deniedCallObserver,absentFunctionObserver,workspaceAbortCode,settleAcpResources,toolEventRecord,runScopedSqlProbe:(fixture,options)=>probe("sql",fixture,options),
  runCandidateWorkspace:(fixture,options)=>probe("workspace-candidate",fixture,options)};
