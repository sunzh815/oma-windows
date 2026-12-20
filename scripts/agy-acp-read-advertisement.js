"use strict";

const assert = require("node:assert/strict");
const {createHash} = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const {DatabaseSync} = require("node:sqlite");
const {pathToFileURL} = require("node:url");
const {VERSION, FINGERPRINT} = require("../src/agents/integrations/antigravity/acp-client");
const proof = require("../src/agents/integrations/antigravity/acp-read-fixture");

const candidateRoot = path.resolve(__dirname, "../work/qualification/antigravity-acp-workspace");
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const legacyNames = ["list_dir", "grep_search", "find_by_name"];
const schemas = {
  read_file: {properties: ["path", "toolSummary"], required: ["path", "toolSummary"]},
  list_files: {properties: ["directory", "toolSummary"], required: ["toolSummary"]},
  search_text: {properties: ["query", "toolSummary"], required: ["query", "toolSummary"]}
};

// gen_metadata is a protobuf message, not an ACP discovery RPC. Walk field
// headers by offset. In particular, never select the whole BLOB or materialize
// its prompts, responses, tool descriptions or unrelated model metadata.
function fields(read, offset, length) {
  const children = [];
  const end = offset + length;
  let fieldCount = 0;
  function varint() {
    let value = 0n;
    for (let i = 0; i < 10 && offset < end; ++i) {
      const byte = read(offset++, 1)[0];
      value |= BigInt(byte & 127) << BigInt(7 * i);
      if (byte < 128) return value;
    }
    throw Error("ACP_DECLARATION_INVALID_VARINT");
  }
  while (offset < end) {
    assert.ok(++fieldCount <= 2048, "ACP_DECLARATION_FIELD_LIMIT");
    const key = Number(varint());
    assert.ok(Number.isSafeInteger(key) && key >= 8 && key <= 0xffffffff, "ACP_DECLARATION_INVALID_TAG");
    const wire = key % 8;
    if (wire === 2) {
      const size = Number(varint());
      assert.ok(Number.isSafeInteger(size) && size <= end - offset, "ACP_DECLARATION_INVALID_LENGTH");
      children.push({tag: Math.floor(key / 8), offset, length: size});
      offset += size;
    } else if (wire === 0) varint();
    else if (wire === 1 || wire === 5) offset += wire === 1 ? 8 : 4;
    else throw Error("ACP_DECLARATION_UNKNOWN_WIRE");
    assert.ok(offset <= end, "ACP_DECLARATION_TRUNCATED");
  }
  return children;
}

function one(nodes, tag) {
  const matches = nodes.filter(n => n.tag === tag);
  assert.equal(matches.length, 1, "ACP_DECLARATION_FIELD_MISSING_OR_AMBIGUOUS");
  return matches[0];
}

function toolNames(read, length, inspect) {
  assert.ok(Number.isSafeInteger(length) && length > 0 && length <= 32 * 1024 * 1024, "ACP_DECLARATION_ROW_LIMIT");
  const modelRequest = one(fields(read, 0, length), 1);
  const declarations = fields(read, modelRequest.offset, modelRequest.length).filter(n => n.tag === 8);
  assert.ok(declarations.length <= 256, "ACP_DECLARATION_COUNT_INVALID");
  const names = new Set();
  for (const declaration of declarations) {
    const parts = fields(read, declaration.offset, declaration.length);
    const entry = one(parts, 1);
    assert.ok(entry.length > 0 && entry.length <= 256, "ACP_DECLARATION_NAME_LIMIT");
    const name = read(entry.offset, entry.length).toString("utf8");
    assert.ok(/^[A-Za-z][A-Za-z0-9_]*$/.test(name) && !names.has(name), "ACP_DECLARATION_NAME_INVALID");
    names.add(name);
    if (inspect) inspect(name, parts);
  }
  return names;
}

function readCatalog(read, length, serverName) {
  assert.match(serverName, /^oma_workspace_[0-9a-f]{32}$/);
  const mcp = {}, prefix = "mcp_" + serverName + "_";
  const names = toolNames(read, length, (name, parts) => {
    if (!name.startsWith("mcp_")) return;
    assert.ok(name.startsWith(prefix), "ACP_DECLARATION_FOREIGN_MCP");
    const op = name.slice(prefix.length);
    assert.ok(Object.hasOwn(schemas, op), "ACP_DECLARATION_UNEXPECTED_MCP_TOOL");
    const spec = one(parts, 3);
    assert.ok(spec.length > 0 && spec.length <= 32768, "ACP_DECLARATION_SCHEMA_LIMIT");
    const bytes = read(spec.offset, spec.length);
    let schema;
    try { schema = JSON.parse(bytes.toString("utf8")); }
    catch { throw Error("ACP_DECLARATION_SCHEMA_NOT_JSON"); }
    const expected = schemas[op];
    assert.equal(schema.type, "object");
    assert.equal(schema.additionalProperties, false);
    assert.deepEqual(Object.keys(schema.properties).sort(), expected.properties);
    assert.deepEqual([...schema.required].sort(), expected.required);
    for (const prop of expected.properties) assert.equal(schema.properties[prop].type, "string");
    mcp[op] = {name, schemaSha256: digest(bytes)};
  });
  assert.ok(names.has("read_file"), "ACP_DECLARATION_NATIVE_READ_MISSING");
  assert.deepEqual(Object.keys(mcp).sort(), Object.keys(schemas).sort(), "ACP_DECLARATION_MCP_SET_INCOMPLETE");
  return {declarationCount: names.size, declarationNamesSha256: digest(JSON.stringify([...names].sort())),
    native: Object.fromEntries(legacyNames.map(name => [name, names.has(name)])), mcp};
}

function withSessionCatalog(sessionId, inspect) {
  assert.match(sessionId, uuid);
  const base = path.resolve(process.env.USERPROFILE, ".gemini/antigravity-cli/conversations");
  const file = path.join(base, sessionId + ".db");
  assert.equal(fs.realpathSync(file), file);
  const info = fs.statSync(file);
  assert.ok(info.isFile() && info.nlink === 1, "ACP_DECLARATION_DB_NOT_REGULAR");
  function ensureClosed() {
    for (const suffix of ["-wal", "-journal"]) {
      if (fs.existsSync(file + suffix)) assert.equal(fs.statSync(file + suffix).size, 0, "ACP_DECLARATION_DB_BUSY");
    }
  }
  ensureClosed();
  const url = pathToFileURL(file);
  url.search = "mode=ro&immutable=1";
  const db = new DatabaseSync(url.href, {readOnly: true});
  try {
    db.exec("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF");
    assert.equal(db.prepare("SELECT type FROM sqlite_master WHERE name='gen_metadata'").get()?.type, "table");
    const slice = db.prepare("SELECT substr(data, ?, ?) AS part FROM gen_metadata WHERE idx=?");
    const result = inspect(db, idx => (offset, size) => {
      const bytes = Buffer.from(slice.get(offset + 1, size, idx).part);
      assert.equal(bytes.length, size, "ACP_DECLARATION_DB_SHORT_READ");
      return bytes;
    });
    ensureClosed();
    const after = fs.statSync(file);
    assert.ok(info.dev === after.dev && info.ino === after.ino && info.size === after.size &&
      info.mtimeMs === after.mtimeMs, "ACP_DECLARATION_DB_CHANGED");
    return result;
  } finally { db.close(); }
}

function boundCandidate(evidenceDir) {
  assert.equal(path.dirname(evidenceDir), candidateRoot);
  assert.match(path.basename(evidenceDir), /^candidate-[A-Za-z0-9]+$/);
  assert.equal(fs.realpathSync(evidenceDir), evidenceDir);
  function source(name) {
    const file = path.join(evidenceDir, name);
    assert.equal(fs.realpathSync(file), file);
    const info = fs.statSync(file);
    assert.ok(info.isFile() && info.nlink === 1 && info.size <= 16 * 1024 * 1024);
    const bytes = fs.readFileSync(file);
    return {hash: digest(bytes), data: JSON.parse(bytes.toString("utf8"))};
  }
  const summary = source("summary.json"), processTree = source("process-tree.json");
  const contract = source("contract.json"), policy = source("workspace-policy.json"), approval = source("boundary-approval.json");
  const s = summary.data, tree = processTree.data, c = contract.data, p = policy.data;
  assert.match(c.runId, uuid);
  assert.equal(s.type, "HOST_ONLY_WORKSPACE_CANDIDATE");
  assert.equal(s.runtimeVersion, VERSION);
  assert.equal(s.runtimeFingerprint, FINGERPRINT);
  assert.equal(s.terminal, "end_turn");
  assert.ok(s.promptCount === 1 && s.authEvidenceCount === 0 && s.cleanup === true && s.remainingAgy === 0);
  assert.deepEqual(s.effectiveConfig, {model:"gemini-4-hydrogen",thought_level:"high",mode:"default"});
  assert.match(s.advertisementSessionId ?? "", uuid, "ACP_DECLARATION_HOST_SESSION_ID_REQUIRED");
  assert.ok(tree.complete && tree.residuals.length === 0 && tree.errors.length === 0 && tree.unownedScoped.length === 0);
  const agent = tree.inspectedRoot;
  assert.ok(Number.isSafeInteger(agent?.pid) && agent.pid > 0 && tree.observed.filter(r =>
    r.pid === agent.pid && r.parentPid === agent.parentPid && r.creationDate === agent.creationDate && r.name.toLowerCase() === "agy.exe").length === 1);
  assert.equal(p.contractHash, contract.hash);
  assert.equal(p.boundaryApprovalHash, approval.hash);
  assert.equal(p.runId, c.runId); assert.equal(p.taskId, c.taskId);
  assert.deepEqual(p.allowedOperations, proof.tools); assert.deepEqual(c.writeFiles, []);
  assert.equal(approval.data.profile, proof.profile);
  const fixture = proof.verifyWorkspace(c.workspace, approval.data);
  proof.assertScope(c, fixture);
  assert.match(p.serverName, /^oma_workspace_[0-9a-f]{32}$/);
  return {s, c, p, agent, summary, processTree, contract, policy, approval, fixture};
}

function catalogRows(db) {
  return db.prepare("SELECT idx, length(data) AS n, typeof(data) AS kind FROM gen_metadata ORDER BY idx LIMIT 9").all();
}

function readConsistentAdvertisement(records, readRow, serverName) {
  const populated = summarizeCatalogs(records, readRow, serverName).rows.filter(row => row.declarationCount > 0);
  assert.ok(populated.length > 0, "ACP_DECLARATION_POPULATED_CATALOG_REQUIRED");
  let verified;
  for (const row of populated) {
    assert.ok(row.assignedCount === proof.tools.length && row.foreignMcpCount === 0, "ACP_DECLARATION_MCP_SET_INCOMPLETE");
    const catalog = readCatalog(readRow(row.index), records[row.index].n, serverName);
    if (verified) assert.deepEqual(catalog, verified, "ACP_DECLARATION_CONFLICTING_CATALOGS");
    else verified = catalog;
  }
  return verified;
}

function captureReadAdvertisement(evidenceDir) {
  const {s, c, p, agent, summary, processTree, contract, policy, fixture} = boundCandidate(evidenceDir);
  assert.equal(c.taskId, "read-read");
  assert.equal(fixture.id, "read");
  assert.equal(s.status, "WORKSPACE_PROPOSAL_OBSERVED");
  assert.equal(s.workspaceHookVerified, true);
  assert.deepEqual(s.operations.map(o=>o.operation), ["read_file"]);
  const completed = s.events.filter(e=>e.status === "completed" || e.status === "failed");
  assert.ok(completed.length === 1 && completed[0].status === "completed" &&
    s.events.some(e=>e.callRef === completed[0].callRef && e.nativeName === "mcp_"+p.serverName+"_read_file"));
  const catalog = withSessionCatalog(s.advertisementSessionId,
    (db, read) => readConsistentAdvertisement(catalogRows(db), read, p.serverName));
  return {version:1, runId:c.runId, taskId:c.taskId, sessionId:s.advertisementSessionId, profile:proof.profile,
    runtimeVersion:VERSION, runtimeFingerprint:FINGERPRINT, serverName:p.serverName, agentPid:agent.pid,
    processTreeSha256:processTree.hash, summarySha256:summary.hash, contractSha256:contract.hash, policySha256:policy.hash, ...catalog};
}

// Postmortem only. An auxiliary model request can have an empty declaration
// set, and its position amongst requests is not stable.
function summarizeCatalogs(records, readRow, serverName) {
  assert.match(serverName, /^oma_workspace_[0-9a-f]{32}$/);
  assert.ok(records.length <= 8, "ACP_DECLARATION_ROW_COUNT_LIMIT");
  const prefix = "mcp_" + serverName + "_";
  const rows = records.map(({idx, n, kind}, index) => {
    assert.ok(idx === index && kind === "blob", "ACP_DECLARATION_INDEX_OR_TYPE");
    const read = readRow(idx);
    let accessed = 0;
    const names = toolNames((offset, length) => {
      accessed += length;
      assert.ok(accessed <= 128 * 1024, "ACP_DECLARATION_INSPECTION_LIMIT");
      return read(offset, length);
    }, n);
    const mcpNames = [...names].filter(name => name.startsWith("mcp_"));
    const assignedCount = mcpNames.filter(name => name.startsWith(prefix) && Object.hasOwn(schemas, name.slice(prefix.length))).length;
    return {index, declarationCount: names.size, assignedCount, foreignMcpCount: mcpNames.length - assignedCount};
  });
  const populated = rows.filter(row => row.declarationCount > 0);
  const absent = populated.length > 0 && populated.every(row => row.assignedCount === 0 && row.foreignMcpCount === 0);
  const present = populated.length > 0 && populated.every(row => row.assignedCount === proof.tools.length && row.foreignMcpCount === 0);
  let classification = "INCONCLUSIVE";
  if (absent) classification = "ASSIGNED_MCP_ABSENT_FROM_ALL_POPULATED_CATALOGS";
  if (present) classification = "ASSIGNED_MCP_PRESENT_IN_ALL_POPULATED_CATALOGS";
  return {classification, rows};
}

function diagnoseMissingReadCatalog(evidenceDir, expected) {
  const {s, c, p, agent, summary, processTree, contract, policy, approval, fixture} = boundCandidate(evidenceDir);
  assert.equal(c.taskId, "read-" + fixture.id);
  if (expected) {
    assert.equal(expected.runId, c.runId);
    assert.equal(expected.taskId, c.taskId);
  }
  assert.equal(s.mode, "workspace-candidate");
  assert.equal(s.status, "DIAGNOSTIC_FAILED");
  assert.equal(s.error, "UNVERIFIED_WORKSPACE_HOOK_OPERATIONS");
  assert.equal(s.stage, "PROMPT");
  assert.equal(s.workspaceHookRequested, true);
  for (const key of ["events", "callbacks", "operations"]) assert.deepEqual(s[key], [], "ACP_DECLARATION_TOOL_ACTIVITY");
  function audit(name) {
    const file = path.join(evidenceDir, name);
    assert.equal(fs.realpathSync(file), file);
    const st = fs.lstatSync(file);
    assert.ok(st.isFile() && st.nlink === 1 && st.size <= 64 * 1024, "ACP_DECLARATION_AUDIT_NOT_REGULAR");
    return fs.readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
  }
  if (fs.existsSync(path.join(evidenceDir, "permission-audit.jsonl"))) {
    assert.equal(audit("permission-audit.jsonl").length, 0, "ACP_DECLARATION_PERMISSION_ACTIVITY");
  }
  assert.ok(audit("workspace-hook-audit.jsonl").every(row => row.event === "preinvocation"), "ACP_DECLARATION_HOOK_ACTIVITY");
  const lifecycle = audit("host-lifecycle.jsonl");
  const contractSha = digest(JSON.stringify(c));
  assert.ok(lifecycle.every(row => row.runId === c.runId && row.taskId === c.taskId && row.contractSha === contractSha));
  assert.equal(lifecycle.filter(row => row.event === "CHILD_CLOSE" && row.pid === agent.pid).length, 1);
  assert.equal(lifecycle.filter(row => row.event === "CLEANUP_COMPLETE" && row.complete === true).length, 1);
  const broker = audit("broker-audit.jsonl");
  const supported = new Set(["write_broker_started", "write_broker_exited", "mcp_initialize_received", "mcp_initialized_received",
    "mcp_initialize_response_written", "mcp_tools_list_received", "mcp_tools_list_response_written"]);
  const started = broker.filter(row => row.event === "write_broker_started");
  assert.equal(started.length, 1);
  assert.ok(started[0].parentPid === agent.pid && Number.isSafeInteger(started[0].pid) && started[0].pid > 0);
  assert.equal(broker.filter(row => row.event === "write_broker_exited").length, 1);
  assert.ok(broker.every(row => supported.has(row.event) && row.pid === started[0].pid && row.parentPid === agent.pid &&
    (!row.event.startsWith("mcp_") || row.contractHash === contractSha)), "ACP_DECLARATION_BROKER_ACTIVITY");
  const catalog = withSessionCatalog(s.advertisementSessionId,
    (db, read) => summarizeCatalogs(catalogRows(db), read, p.serverName));
  return {version:1, qualificationCredit:false, runId:c.runId, taskId:c.taskId, sessionId:s.advertisementSessionId,
    runtimeVersion:VERSION, runtimeFingerprint:FINGERPRINT, processTreeSha256:processTree.hash, summarySha256:summary.hash,
    contractSha256:contract.hash, policySha256:policy.hash, boundaryApprovalSha256:approval.hash, ...catalog};
}

module.exports = {captureReadAdvertisement, readCatalog, diagnoseMissingReadCatalog, summarizeCatalogs, readConsistentAdvertisement, boundCandidate};
