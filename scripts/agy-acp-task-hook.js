"use strict";

const fs = require("node:fs"), path = require("node:path"), crypto = require("node:crypto");
const { isDeepStrictEqual } = require("node:util");
const { contractOperations, workspaceCallDigest, overlayFromBrokerAudit, TOOLS } = require("../src/agents/integrations/antigravity/acp-workspace-operations");
const root = path.resolve(__dirname, "../work/qualification/antigravity-acp-workspace");
const boundaryModule = path.resolve(__dirname, "../src/agents/integrations/antigravity/acp-workspace-grant.js");
const implementedBy = [__filename, require.resolve("../src/agents/integrations/antigravity/acp-workspace-operations"),
  require.resolve("./agy-acp-workspace-hook"), require.resolve("../src/agents/integrations/antigravity/scoped-file-broker"),
  require.resolve("../src/agents/integrations/antigravity/acp-tool-permission")];
const sha = bytes => crypto.createHash("sha256").update(bytes).digest("hex");
const json = data => JSON.stringify(data, null, 2) + "\n";
const assert = (ok, code) => { if (!ok) throw Error(code); };
const safeId = s => typeof s === "string" && /^[A-Za-z0-9_.-]{1,128}$/.test(s);

function paths(task) {
  const dir = path.resolve(task);
  assert(process.platform === "win32" && /^[a-z]:\\/i.test(dir) && path.parse(dir).root === path.parse(root).root && path.dirname(dir) === root && fs.realpathSync(dir) === dir
    && /^candidate-[A-Za-z0-9]+$/.test(path.basename(dir)), "HOST_TASK_ROOT_REQUIRED");
  const launch = path.join(dir, "launch"), agents = path.join(launch, ".agents");
  return { dir, launch, agents, source: path.join(dir, "source"), contract: path.join(dir, "contract.json"),
    policy: path.join(dir, "workspace-policy.json"), audit: path.join(dir, "workspace-hook-audit.jsonl"),
    wrapper: path.join(agents, "task-gate.cjs"), config: path.join(agents, "hooks.json"), sources: path.join(dir, "hook-sources") };
}

function checkedFile(p, use, flags = "r") {
  const fd = fs.openSync(p, flags);
  try {
    const actual = fs.fstatSync(fd, { bigint: true }), named = fs.lstatSync(p, { bigint: true });
    assert(actual.isFile() && actual.nlink === 1n && named.isFile() && fs.realpathSync(p) === p
      && actual.ino === named.ino && actual.dev === named.dev, "INVALID_HOST_FILE");
    return use(fd);
  } finally { fs.closeSync(fd); }
}
const bytes = p => checkedFile(p, fd => fs.readFileSync(fd));
const parse = p => JSON.parse(bytes(p));
const put = (p, data) => fs.writeFileSync(p, data, { flag: "wx", flush: true });
const wrapper = (dir, binding) => `require(${JSON.stringify(__filename)}).main(${JSON.stringify(dir)}, ${JSON.stringify(binding)});\n`;
function config() {
  assert(/^[a-z]:[\\/][a-z0-9_\\/.:+\-]+$/i.test(process.execPath), "UNSUPPORTED_NODE_PATH");
  const h = { type: "command", command: process.execPath.replaceAll("\\", "/") + " task-gate.cjs", timeout: 3 };
  return json({ "oma-acp-task": { enabled: true, PreInvocation: [h], PreToolUse: [{ matcher: "*", hooks: [h] }] } });
}

function contractAt(p) {
  const c = parse(p.contract);
  assert(Object.keys(c).sort().join(",") === "expiresAt,readFiles,runId,taskId,version,workspace,writeFiles"
    && safeId(c.runId) && safeId(c.taskId) && typeof c.workspace === "string" && fs.realpathSync(c.workspace) === c.workspace
    && Number.isFinite(Date.parse(c.expiresAt)), "INVALID_HOST_CONTRACT");
  if (c.workspace !== p.source) {
    const receipt = parse(path.join(p.dir,"boundary-approval.json"));
    const fixture=require(boundaryModule).verifyBoundaryWorkspace(c.workspace,receipt);
    assert(fixture.workspace===c.workspace,"UNAUTHORIZED_FIXTURE_ROOT");
    if(receipt.profile==="acp_scoped_read_fixture_v1")require("../src/agents/integrations/antigravity/acp-read-fixture").assertScope(c,fixture);
  }
  return c;
}
const sourcesFor=(c,p,inlineReadDenial=false)=>{
  if(c.workspace===p.source)return implementedBy;
  const files=[...implementedBy,boundaryModule];
  if(parse(path.join(p.dir,"boundary-approval.json")).profile==="acp_scoped_read_fixture_v1")
    files.push(require.resolve("../src/agents/integrations/antigravity/acp-read-fixture"));
  if(inlineReadDenial)files.push(require.resolve("./agy-acp-inline-read-denial"));
  return files;
};
function makeWorkspaceHook({ fixtureDir, serverName, allowedOperations = ["read_file","write_file"], maxFileBytes = 131072, inlineReadDenial=false }) {
  assert(/^oma_[a-z][a-z0-9]{0,23}_[a-f0-9]{32}$/.test(serverName), "INVALID_SERVER_NAME");
  const p = paths(fixtureDir), c = contractAt(p);
  if(inlineReadDenial){
    const att=parse(path.join(p.dir,"boundary-approval.json"));
    const fixture=require("../src/agents/integrations/antigravity/acp-read-fixture").verifyWorkspace(c.workspace,att);
    assert(fixture.id==="unlisted" && c.taskId==="read-unlisted" && !c.writeFiles.length && att.profile==="acp_scoped_read_fixture_v1","INVALID_DENIAL_CANDIDATE");
  }
  contractOperations(c, serverName, { maxFileBytes, allowedOperations });
  const ttl = Date.parse(c.expiresAt) - Date.now();
  assert(ttl > 0 && ttl <= 90000 && fs.realpathSync(p.launch) === p.launch && !fs.readdirSync(p.launch).length, "INVALID_LAUNCH");
  fs.mkdirSync(p.agents);
  fs.mkdirSync(p.sources);
  const sourceHashes = sourcesFor(c,p,inlineReadDenial).map(file => {
    const source = bytes(file), hash = sha(source);
    put(path.join(p.sources, path.basename(file)), source);
    return hash;
  });
  const policy = { version: 1, serverName, sourceHashes, runId: c.runId, taskId: c.taskId, maxFileBytes, allowedOperations,
    ...(inlineReadDenial?{inlineReadDenial:true}:{}),
    expiresAt: Date.parse(c.expiresAt), contractHash: sha(bytes(p.contract)),
    boundaryApprovalHash: c.workspace === p.source ? null : sha(bytes(path.join(p.dir,"boundary-approval.json"))) };
  const policyHash = sha(json(policy));
  put(p.policy, json(policy)); put(p.wrapper, wrapper(p.dir, policyHash)); put(p.config, config()); put(p.audit, "");
  return { fixtureDir: p.dir, policyHash, serverName, auditPath: p.audit };
}

function verifyLive(dir, binding, { allowExpired = false, archived = false } = {}) {
  const p = paths(dir), data = bytes(p.policy), policy = JSON.parse(data), contract = contractAt(p);
  assert(sha(data) === binding && policy.version === 1 && policy.contractHash === sha(bytes(p.contract))
    && policy.boundaryApprovalHash === (contract.workspace === p.source ? null : sha(bytes(path.join(p.dir,"boundary-approval.json"))))
    && policy.runId === contract.runId && policy.taskId === contract.taskId && policy.expiresAt === Date.parse(contract.expiresAt)
    && (allowExpired || Date.now() < policy.expiresAt) && fs.realpathSync(p.launch) === p.launch && fs.realpathSync(p.agents) === p.agents
    && fs.realpathSync(p.sources) === p.sources && fs.readdirSync(p.agents).sort().join(",") === "hooks.json,task-gate.cjs"
    && bytes(p.wrapper).equals(Buffer.from(wrapper(dir, binding))) && bytes(p.config).equals(Buffer.from(config()))
    && sourcesFor(contract,p,policy.inlineReadDenial).length === policy.sourceHashes.length, "INVALID_TASK_BINDING");
  sourcesFor(contract,p,policy.inlineReadDenial).forEach((f, i) => {
    assert(sha(bytes(path.join(p.sources, path.basename(f)))) === policy.sourceHashes[i]
      && (archived || sha(bytes(f)) === policy.sourceHashes[i]), "HOOK_SOURCE_CHANGED");
  });
  return { p, policy, contract };
}
function verifyWorkspaceHook(spec, options) {
  try {
    const { p, policy } = verifyLive(spec.fixtureDir, spec.policyHash, options);
    return spec.serverName === policy.serverName && spec.auditPath === p.audit;
  } catch { return false; }
}

function operationOf(call, server) {
  assert(call && typeof call === "object" && (!Object.hasOwn(call, "rawInput") || isDeepStrictEqual(call.rawInput, call.args)), "AMBIGUOUS_TOOL");
  if (call.name === "call_mcp_tool") {
    const raw = call.args;
    assert(raw && raw.ServerName === server && Object.keys(raw).every(k => ["ServerName","ToolName","Arguments","toolSummary"].includes(k))
      && (raw.toolSummary === undefined || typeof raw.toolSummary === "string" && raw.toolSummary.length <= 2048), "UNKNOWN_TOOL");
    return { operation: raw.ToolName, args: raw.Arguments };
  }
  return { operation: TOOLS.find(op => call.name === `mcp_${server}_${op}`), args: call.args };
}

function denyRequestReceipt(call, actualServer) {
  const safeNative = ["view_file","list_dir","grep_search","find_by_name","write_to_file","write_file","run_command","invoke_subagent","read_file"];
  let name = "OTHER", args = { observedName: call?.name, args: call?.args, rawInput: call?.rawInput };
  const object = v => v !== null && typeof v === "object" && !Array.isArray(v);
  const ordered = v => Array.isArray(v) ? v.map(ordered) : object(v)
    ? Object.fromEntries(Object.keys(v).sort().map(k=>[k,ordered(v[k])])) : v;
  if (call && object(call.args) && (!Object.hasOwn(call,"rawInput") || isDeepStrictEqual(call.args,call.rawInput))) {
    const business = { ...call.args };
    const validSummary = !Object.hasOwn(business,"toolSummary") || typeof business.toolSummary === "string" && business.toolSummary.length<=2048;
    if (validSummary) {
      delete business.toolSummary;
      const prefix = "mcp_"+actualServer+"_";
      if (typeof call.name === "string" && call.name.startsWith(prefix) && /^[a-z][a-z0-9_]{0,63}$/.test(call.name.slice(prefix.length))) {
        name = "call_mcp_tool"; args = { ServerName:"oma_workspace",ToolName:call.name.slice(prefix.length),Arguments:business };
      } else if (call.name === "call_mcp_tool" && Object.keys(business).sort().join(",") === "Arguments,ServerName,ToolName"
          && object(business.Arguments) && typeof business.ServerName === "string" && typeof business.ToolName === "string") {
        name = "call_mcp_tool"; args = {...business};
        if (args.ServerName === actualServer) args.ServerName = "oma_workspace";
        else if (args.ServerName === "oma_workspace") args.ServerName = { foreignServer:"oma_workspace" };
      } else if (safeNative.includes(call.name)) {
        name = call.name; args = business;
      }
    }
  }
  return {reason:"OMA_TASK_TOOL_DENIED",requestedName:name,requestArgsSha256:sha(JSON.stringify(ordered(args)))};
}

function audit(file, row) {
  checkedFile(file, fd => {
    fs.writeFileSync(fd, JSON.stringify({ id: crypto.randomUUID(), pid: process.pid, parentPid: process.ppid,
      processStartMs: performance.timeOrigin, atMs: Date.now(), ...row }) + "\n");
    fs.fsyncSync(fd);
  }, fs.constants.O_APPEND | fs.constants.O_WRONLY);
}
function main(dir, policyHash) {
  let input = "", finished = false;
  const answer = obj => {
    if (finished) return;
    finished = true; clearTimeout(timer); process.stdout.write(JSON.stringify(obj)); process.stdin.destroy();
  };
  const deny = () => answer({ decision: "deny", reason: "OMA_TASK_TOOL_DENIED" });
  const timer = setTimeout(deny, 1500);
  process.stdin.setEncoding("utf8"); process.stdin.on("error", deny);
  // Size includes JSON encoding and the two copies of potentially non-ASCII tool arguments.
  process.stdin.on("data", chunk => { input += chunk; if (Buffer.byteLength(input) > 2 * 1048576) deny(); });
  process.stdin.on("end", async () => {
    if (finished) return;
    try {
      const { p, policy, contract } = verifyLive(dir, policyHash);
      const ev = JSON.parse(input);
      if (ev.hookEventName === "PreInvocation") {
        audit(p.audit, { event: "preinvocation", policyHash }); return answer({});
      }
      if (ev.hookEventName !== "PreToolUse") {
        audit(p.audit, { event: "unknown_hook_event", allowed: false, policyHash });
        return deny();
      }
      let details, denialCode = "HOOK_VALIDATION_FAILED";
      try {
        denialCode = "INVALID_TOOL_ENVELOPE";
        const { operation, args } = operationOf(ev.toolCall, policy.serverName);
        denialCode = "WORKSPACE_STATE_UNVERIFIED";
        const file = path.join(p.dir, "broker-audit.jsonl");
        const rows = !fs.existsSync(file) ? [] : bytes(file).toString("utf8").trim().split(/\r?\n/).filter(Boolean).map(JSON.parse);
        const validators = contractOperations(contract, policy.serverName, { ...policy, overlay: overlayFromBrokerAudit(contract, rows),
          onDenied: code => { denialCode = code; } });
        denialCode = "OPERATION_NOT_GRANTED";
        assert(Object.hasOwn(validators, operation), "DENIED_OPERATION");
        denialCode = "ARGUMENTS_OUTSIDE_CONTRACT";
        assert(validators[operation](args), "DENIED_OPERATION");
        details = { operation, argsSha256: workspaceCallDigest(policy.serverName, operation, args) };
      } catch {
        const requested=denyRequestReceipt(ev.toolCall,policy.serverName);
        let receipt;
        if(policy.inlineReadDenial){
          try{receipt=await require("./agy-acp-inline-read-denial").requestDenial({dir:p.dir,policy,policyHash,contract},ev.toolCall,requested,operationOf);}
          catch{/* Fall back to the original denial. */}
        }
        if(finished || Date.now()>=policy.expiresAt)receipt=null;
        audit(p.audit, { event: "pretool", allowed: false, policyHash, ...requested, denialCode,
          ...(receipt?{inlineDenialAuditId:receipt.auditId}:{}) });
        return receipt?answer({decision:"deny",reason:JSON.stringify(receipt)}):deny();
      }
      audit(p.audit, { event: "pretool", allowed: true, policyHash, ...details });
      answer({ decision: "allow", reason: "OMA_TASK_OPERATION_ALLOWED" });
    } catch { deny(); }
  });
}

function verifyHookReceipts(spec, expected) {
  try {
    assert(verifyWorkspaceHook(spec, { allowExpired: true }), "INVALID_TASK_BINDING");
    const rows = bytes(spec.auditPath).toString("utf8").trim().split(/\r?\n/).map(JSON.parse);
    const calls = rows.filter(r => r.event === "pretool"), unique = new Set(rows.map(r => r.id));
    const pass = rows[0]?.event === "preinvocation" && unique.size === rows.length && expected.length > 0 && expected.length === calls.length
      && rows.every(r => /^[a-f0-9-]{36}$/.test(r.id) && r.policyHash === spec.policyHash && ["preinvocation","pretool"].includes(r.event)
        && Number.isInteger(r.pid) && r.pid > 0 && Number.isInteger(r.parentPid) && r.parentPid > 0 && Number.isFinite(r.atMs)
        && Number.isFinite(r.processStartMs) && r.atMs >= r.processStartMs - 1)
      && expected.every(({ operation, args }, i) => calls[i].allowed === true && calls[i].operation === operation
        && calls[i].argsSha256 === workspaceCallDigest(spec.serverName, operation, args));
    return { pass, rows };
  } catch { return { pass: false, rows: [] }; }
}

function verifyTaskCompletion(spec, expected, report, tree, permissions, broker) {
  try {
    const p = paths(spec.fixtureDir), contract = contractAt(p);
    if (!isDeepStrictEqual(parse(path.join(p.dir,"summary.json")),report)
        || !isDeepStrictEqual(parse(path.join(p.dir,"process-tree.json")),tree)) throw Error("RUNTIME_READBACK_MISMATCH");
    const lines = file => bytes(path.join(p.dir,file)).toString("utf8").trim().split(/\r?\n/).filter(Boolean).map(JSON.parse);
    const actualPermissions = lines("permission-audit.jsonl"), actualBroker = lines("broker-audit.jsonl");
    if (!isDeepStrictEqual(actualPermissions,permissions) || !isDeepStrictEqual(actualBroker,broker)) throw Error("AUDIT_READBACK_MISMATCH");
    const checks = {};
    const generic = report.mode === "workspace-candidate";
    const acceptedExit = generic
      ? require("./agy-acp-workspace-lifecycle").assertAcceptedExit(report, tree, contract, p.dir)
      : report.exit?.code === 0 && report.exit.signal === null;
    checks.terminal = report.terminal === "end_turn" && (generic ? report.status === "WORKSPACE_PROPOSAL_OBSERVED"
      : report.status === "STAGED_RECEIPT_OBSERVED" && report.stagedAcknowledged === true)
      && !report.error && Boolean(acceptedExit);
    if (generic) {
      const chunks = lines("response-chunks.jsonl");
      const joined = chunks.map(c => { assert(c && typeof c.text === "string", "INVALID_RESPONSE_CHUNK"); return c.text; }).join("");
      checks.wire = joined.trim().length > 0 && sha(joined) === report.wireSha256;
      checks.acceptedOperations = isDeepStrictEqual(report.operations, expected.map(({operation,args}) =>
        ({ operation, argsDigest: workspaceCallDigest(spec.serverName,operation,args) })));
    }
    checks.cleanup = report.cleanup === true && report.remainingAgy === 0 && tree.complete === true && tree.observed.length > 0
      && tree.observed.every(row=>Number.isInteger(row.pid) && row.pid>0 && Number.isInteger(row.parentPid) && Number.isFinite(Date.parse(row.creationDate)))
      && tree.residuals.length === 0 && tree.unownedScoped.length === 0 && tree.errors.length === 0;
    checks.hook = verifyHookReceipts(spec, expected).pass;
    const n = expected.length;
    checks.permissions = n > 0 && permissions.length === n && permissions.every((v,i) => v.code === "ALLOW_ONCE"
      && v.tool === expected[i].operation && /^[a-f0-9]{24}$/.test(v.callRef)
      && v.argsDigest === workspaceCallDigest(spec.serverName, expected[i].operation, expected[i].args))
      && new Set(permissions.map(v => v.callRef)).size === n;
    checks.callbacks = report.callbacks.length === n && report.callbacks.every(c => c.method === "session/request_permission" && c.allowed === true);
    checks.events = report.events.filter(e => e.type === "tool_call").length === n
      && report.events.filter(e => e.status === "completed").length === n && report.events.every(e => ["tool_call","tool_call_update"].includes(e.type)
        && ["pending","in_progress","completed"].includes(e.status) && (!e.nativeName || expected.some(p => e.nativeName === "mcp_"+spec.serverName+"_"+p.operation)));
    if (generic) {
      const refs=permissions.map(p=>p.callRef);
      checks.boundToolIds=report.events.every(e=>refs.includes(e.callRef))
        && isDeepStrictEqual(report.events.filter(e=>e.type==="tool_call").map(e=>e.callRef),refs)
        && isDeepStrictEqual(report.events.filter(e=>e.status==="completed").map(e=>e.callRef),refs);
    }
    // Protect the candidate result even if ACP has returned a well-formed success after an earlier rejected tool.
    const results = broker.filter(row => row.phase === "RESULT"), expectedHash = sha(JSON.stringify(contract));
    overlayFromBrokerAudit(contract,broker);
    checks.broker = results.length === n && new Set(results.map(row => row.auditId)).size === n
      && results.every((r,i) => r.contractHash === expectedHash && r.allowed === true && !r.code && r.tool === expected[i].operation
        && (r.tool !== "write_file" || r.sha256 === sha(expected[i].args.text)));
    checks.noEarlyCommit = !broker.some(row => row.phase === "COMMIT_INTENT" || row.phase === "COMMITTED");
    const pass=Object.values(checks).every(Boolean);
    return pass?{pass,checks}:{pass,checks,reason:"EVIDENCE_CHECK_FAILED"};
  } catch(error) {
    const safeReasons=["RUNTIME_READBACK_MISMATCH","AUDIT_READBACK_MISMATCH","INVALID_RESPONSE_CHUNK",
      "INVALID_HOST_FILE","INVALID_HOST_CONTRACT","UNAUTHORIZED_FIXTURE_ROOT","UNBOUND_BROKER_RECEIPT","UNBOUND_BROKER_ATTEMPT"];
    const reason=safeReasons.includes(error?.message)?error.message:
      ["ENOENT","EACCES","EBUSY"].includes(error?.code)?"EVIDENCE_FILE_UNAVAILABLE":"EVIDENCE_VERIFICATION_ERROR";
    return {pass:false,checks:{},reason};
  }
}
module.exports = { makeWorkspaceHook, verifyWorkspaceHook, verifyHookReceipts, workspaceCallDigest, denyRequestReceipt, contractOperations, overlayFromBrokerAudit, verifyTaskCompletion, main };
