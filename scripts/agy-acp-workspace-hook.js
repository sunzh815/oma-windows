"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { isDeepStrictEqual } = require("node:util");
const { relativePath } = require("../src/agents/integrations/antigravity/scoped-file-broker");

const base = path.resolve(__dirname, "../work/diagnostics/agy-acp-coding-readiness");
const filePolicy = require.resolve("../src/agents/integrations/antigravity/scoped-file-broker");
const sha = bytes => crypto.createHash("sha256").update(bytes).digest("hex");
const json = x => JSON.stringify(x, null, 2) + "\n";
const plain = x => x && typeof x === "object" && !Array.isArray(x);
const keys = (o, allowed, required = allowed) => plain(o) && required.every(k => Object.hasOwn(o, k)) && Object.keys(o).every(k => allowed.includes(k));
const requireCondition = (v, code) => { if (!v) throw Error(code); };

function fixturePaths(directory) {
  const d = path.resolve(directory);
  requireCondition(path.dirname(d) === base && fs.realpathSync(d) === d && /^broker-sql-[a-zA-Z0-9]+$/.test(path.basename(d)), "INVALID_FIXTURE");
  const launch = path.join(d, "launch");
  const hooks = path.join(launch, ".agents");
  return { d, launch, hooks, contract: path.join(d, "contract.json"), policy: path.join(d, "acp-hook-policy.json"),
    audit: path.join(d, "workspace-hook-audit.jsonl"), runner: path.join(hooks, "workspace-gate.cjs"), config: path.join(hooks, "hooks.json") };
}

function regular(p) {
  const stat = fs.lstatSync(p);
  requireCondition(stat.isFile() && stat.nlink === 1 && fs.realpathSync(p) === p, "INVALID_BOUND_FILE");
  return fs.readFileSync(p);
}

function inspectContract(p) {
  const c = JSON.parse(regular(p.contract));
  requireCondition(c.version === 1 && c.runId === path.basename(p.d) && typeof c.taskId === "string"
    && c.workspace === path.join(p.d, "source") && fs.realpathSync(c.workspace) === c.workspace
    && Array.isArray(c.readFiles) && c.readFiles.length <= 32 && Array.isArray(c.writeFiles) && c.writeFiles.length <= 32
    && c.readFiles.every(file => relativePath(file) === file)
    && c.writeFiles.every(e => keys(e, ["path", "expectedHash", "allowDelete"]) && relativePath(e.path) === e.path
      && e.allowDelete === false && (e.expectedHash === null || (/^[0-9a-f]{64}$/.test(e.expectedHash) && c.readFiles.includes(e.path))))
    && new Set(c.readFiles.map(f => f.toLowerCase())).size === c.readFiles.length
    && new Set(c.writeFiles.map(e => e.path.toLowerCase())).size === c.writeFiles.length, "INVALID_WORKSPACE_CONTRACT");
  return c;
}

function configText() {
  requireCondition(/^[a-z]:[\\/][a-z0-9_\\/.:+\-]+$/i.test(process.execPath), "UNSUPPORTED_HOOK_NODE_PATH");
  const handler = { type: "command", command: process.execPath.replaceAll("\\", "/") + " workspace-gate.cjs", timeout: 3 };
  return json({ "oma-acp-workspace": { enabled: true, PreInvocation: [handler], PreToolUse: [{ matcher: "*", hooks: [handler] }] } });
}
function wrapperText(p, binding) {
  return `require(${JSON.stringify(__filename)}).main(${JSON.stringify(p.d)}, ${JSON.stringify(binding)});\n`;
}
function makeWorkspaceHook({ fixtureDir, serverName }) {
  const p = fixturePaths(fixtureDir);
  requireCondition(/^oma_[a-z][a-z0-9]{0,23}_[a-f0-9]{32}$/.test(serverName), "INVALID_HOST_SERVER");
  const contract = inspectContract(p);
  const ttl = Date.parse(contract.expiresAt) - Date.now();
  requireCondition(ttl > 0 && ttl <= 90000 && fs.realpathSync(p.launch) === p.launch && !fs.readdirSync(p.launch).length, "INVALID_LAUNCH_OR_DEADLINE");
  const policy = { version: 1, serverName, contractHash: sha(regular(p.contract)), hookHash: sha(regular(__filename)),
    pathPolicyHash: sha(regular(filePolicy)), expiresAt: Date.parse(contract.expiresAt) };
  const policyHash = sha(json(policy));
  fs.mkdirSync(p.hooks);
  fs.writeFileSync(p.policy, json(policy), { flag: "wx" });
  fs.writeFileSync(p.runner, wrapperText(p, policyHash), { flag: "wx" });
  fs.writeFileSync(p.config, configText(), { flag: "wx" });
  fs.writeFileSync(p.audit, "", { flag: "wx" });
  return { fixtureDir: p.d, serverName, policyHash, auditPath: p.audit };
}

function loadBound(fixtureDir, policyHash, allowExpired) {
  const p = fixturePaths(fixtureDir);
  const data = regular(p.policy);
  requireCondition(sha(data) === policyHash, "POLICY_BINDING_CHANGED");
  const policy = JSON.parse(data);
  requireCondition(policy.hookHash === sha(regular(__filename)) && policy.pathPolicyHash === sha(regular(filePolicy))
    && policy.contractHash === sha(regular(p.contract)) && (allowExpired || Date.now() < policy.expiresAt)
    && regular(p.runner).toString("utf8") === wrapperText(p, policyHash) && regular(p.config).toString("utf8") === configText()
    && isDeepStrictEqual(fs.readdirSync(p.hooks).sort(), ["hooks.json", "workspace-gate.cjs"]), "HOOK_BINDING_CHANGED");
  const c = inspectContract(p);
  requireCondition(policy.expiresAt === Date.parse(c.expiresAt), "DEADLINE_BINDING_CHANGED");
  return { p, policy, contract: c };
}
function verifyWorkspaceHook(spec, { allowExpired = false } = {}) {
  try {
    const { p, policy } = loadBound(spec.fixtureDir, spec.policyHash, allowExpired);
    return policy.serverName === spec.serverName && p.audit === spec.auditPath;
  } catch { return false; }
}

function normalized(operation, raw) {
  const required = operation === "read_file" ? ["path"] : ["path", "expectedHash", "text"];
  requireCondition(keys(raw, [...required, "toolSummary"], required)
    && (raw.toolSummary === undefined || (typeof raw.toolSummary === "string" && raw.toolSummary.length <= 2048)), "ARGUMENT_SHAPE");
  return Object.fromEntries(required.map(k => [k, raw[k]]));
}
function workspaceCallDigest(serverName, operation, args) {
  requireCondition(["read_file", "write_file"].includes(operation), "UNKNOWN_OPERATION");
  return sha(JSON.stringify([serverName, operation, normalized(operation, args)]));
}

function exactOperation(call, policy, contract) {
  requireCondition(plain(call), "INVALID_TOOL");
  const server = policy.serverName;
  let operation, args;
  if (call.name === "call_mcp_tool") {
    const w = call.args;
    requireCondition(keys(w, ["ServerName", "ToolName", "Arguments", "toolSummary"], ["ServerName", "ToolName", "Arguments"])
      && w.ServerName === server && (w.toolSummary === undefined || typeof w.toolSummary === "string" && w.toolSummary.length <= 2048), "TOOL_OUTSIDE_CONTRACT");
    operation = w.ToolName; args = w.Arguments;
  } else {
    operation = ["read_file", "write_file"].find(name => call.name === `mcp_${server}_${name}`);
    args = call.args;
  }
  requireCondition(["read_file", "write_file"].includes(operation), "TOOL_OUTSIDE_CONTRACT");
  if (Object.hasOwn(call, "rawInput")) requireCondition(isDeepStrictEqual(call.rawInput, call.args), "AMBIGUOUS_INPUT");
  const business = normalized(operation, args);
  requireCondition(typeof business.path === "string" && relativePath(business.path) === business.path, "INVALID_PATH");
  if (operation === "read_file") {
    requireCondition(contract.readFiles.includes(business.path), "PATH_NOT_AUTHORIZED");
  } else {
    const grant = contract.writeFiles.find(w => w.path === business.path);
    requireCondition(grant && grant.expectedHash === business.expectedHash && typeof business.text === "string"
      && Buffer.byteLength(business.text) <= 8192 && Buffer.from(business.text).toString("utf8") === business.text, "WRITE_NOT_AUTHORIZED");
  }
  return { operation, argsSha256: workspaceCallDigest(server, operation, business) };
}

function appendDecision(file, row) {
  const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_APPEND);
  try {
    const s = fs.fstatSync(fd), n = fs.lstatSync(file);
    requireCondition(n.isFile() && s.isFile() && s.nlink === 1 && n.ino === s.ino && n.dev === s.dev && fs.realpathSync(file) === file, "INVALID_AUDIT");
    fs.writeFileSync(fd, JSON.stringify({ id: crypto.randomUUID(), pid: process.pid, parentPid: process.ppid,
      processStartMs: performance.timeOrigin, atMs: Date.now(), ...row }) + "\n");
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
}

function main(fixtureDir, policyHash) {
  let input = "", finished = false;
  const reply = value => {
    if (finished) return;
    finished = true; clearTimeout(timer);
    process.stdout.write(JSON.stringify(value)); process.stdin.destroy();
  };
  const deny = () => reply({ decision: "deny", reason: "OMA_WORKSPACE_DENIED" });
  const timer = setTimeout(deny, 1450);
  process.stdin.setEncoding("utf8");
  process.stdin.on("error", deny);
  process.stdin.on("data", text => { input += text; if (Buffer.byteLength(input) > 65536) deny(); });
  process.stdin.on("end", () => {
    if (finished) return;
    try {
      const { p, policy, contract } = loadBound(fixtureDir, policyHash, false);
      const event = JSON.parse(input);
      if (event.hookEventName === "PreInvocation") {
        appendDecision(p.audit, { event: "preinvocation", policyHash });
        return reply({});
      }
      requireCondition(event.hookEventName === "PreToolUse", "UNKNOWN_HOOK_EVENT");
      let accepted;
      try { accepted = exactOperation(event.toolCall, policy, contract); }
      catch {
        appendDecision(p.audit, { event: "pretool", allowed: false, policyHash });
        return deny();
      }
      appendDecision(p.audit, { event: "pretool", allowed: true, policyHash, ...accepted });
      reply({ decision: "allow", reason: "OMA_WORKSPACE_EXACT_OPERATION" });
    } catch { deny(); }
  });
}

function verifyHookReceipts(spec, expected) {
  try {
    if (!verifyWorkspaceHook(spec, { allowExpired: true })) throw Error("HOOK_BINDING_CHANGED");
    const rows = regular(spec.auditPath).toString("utf8").trim().split(/\r?\n/).filter(Boolean).map(JSON.parse);
    const tools = rows.filter(row => row.event === "pretool");
    const ids = new Set(rows.map(row => row.id));
    const valid = rows.length > 0 && ids.size === rows.length && rows.some(r => r.event === "preinvocation")
      && rows.every(r => ["preinvocation","pretool"].includes(r.event) && r.policyHash === spec.policyHash
        && Number.isInteger(r.pid) && r.pid > 0 && Number.isInteger(r.parentPid) && r.parentPid > 0
        && Number.isFinite(r.processStartMs) && r.atMs >= r.processStartMs - 1)
      && expected.length === tools.length && expected.every(({ operation, args }, i) => tools[i].allowed === true
        && tools[i].operation === operation && tools[i].argsSha256 === workspaceCallDigest(spec.serverName, operation, args));
    return { pass: valid, rows };
  } catch { return { pass: false, rows: [] }; }
}

module.exports = { makeWorkspaceHook, verifyWorkspaceHook, verifyHookReceipts, workspaceCallDigest, main };
