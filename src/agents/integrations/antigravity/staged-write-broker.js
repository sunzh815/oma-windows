"use strict";
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");
const { ScopedFileBroker, relativePath } = require("./scoped-file-broker.js");
const TOOLS = Object.freeze(["read_file", "list_files", "search_text", "write_file", "delete_file"]);
const hash = value => crypto.createHash("sha256").update(value).digest("hex");
const fail = code => Object.assign(new Error(code), { code });
const object = x => x !== null && typeof x === "object" && !Array.isArray(x);
function keys(x, allowed, required = allowed) {
  if (!object(x) || Object.keys(x).some(k => !allowed.includes(k)) || required.some(k => !Object.hasOwn(x, k))) throw fail("INVALID_ARGUMENTS");
}
function validHash(x) { return x === null || (typeof x === "string" && /^[a-f0-9]{64}$/.test(x)); }
function inside(root, file) { const rel = path.relative(root, file); return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel)); }

// Experimental tool implementation only. Not registered in a Runtime Registry,
// not a production grant, and not a substitute for real AGY qualification.
class StagedWriteBroker {
  #changes = new Map();
  #state = "OPEN";
  #manifest;
  #contract;
  #read;
  #guardPath;
  #auditPath;
  #spawn;
  #authorize;
  constructor(contract, { readGuardPath, writeGuardPath, auditPath, authorizeCommit, spawn = spawnSync, readOnly = false } = {}) {
    keys(contract, ["version", "runId", "taskId", "workspace", "readFiles", "writeFiles", "expiresAt"]);
    if (contract.version !== 1 || ![contract.runId, contract.taskId].every(x => typeof x === "string" && /^[a-zA-Z0-9_.-]{1,128}$/.test(x))
      || !Array.isArray(contract.readFiles) || !Array.isArray(contract.writeFiles) || contract.writeFiles.length > 32
      || (readOnly ? contract.writeFiles.length !== 0 || contract.readFiles.length === 0 : contract.writeFiles.length === 0)) throw fail("INVALID_HOST_CONTRACT");
    const remaining = Date.parse(contract.expiresAt) - Date.now();
    if (!(remaining > 0 && remaining <= 90000)) throw fail("INVALID_DEADLINE");
    const writable = contract.writeFiles.map(entry => {
      keys(entry, ["path", "expectedHash", "allowDelete"]);
      if (!validHash(entry.expectedHash) || typeof entry.allowDelete !== "boolean") throw fail("INVALID_HOST_CONTRACT");
      return { ...entry, path: relativePath(entry.path) };
    });
    if (new Set(writable.map(x => x.path.toLowerCase())).size !== writable.length) throw fail("DUPLICATE_PATH");
    for (const entry of writable) if (entry.expectedHash !== null && !contract.readFiles.includes(entry.path)) throw fail("WRITE_REQUIRES_READ_GRANT");
    this.#contract = structuredClone({ ...contract, writeFiles: writable });
    this.#manifest = new Map(writable.map(x => [x.path, x]));
    this.contractHash = hash(JSON.stringify(this.#contract));
    this.#auditPath = path.resolve(auditPath || "");
    this.#guardPath = path.resolve(writeGuardPath || path.join(__dirname, "../../../../work/build/oma-write-guard/oma-write-guard.exe"));
    if (!auditPath || inside(path.resolve(contract.workspace), this.#guardPath) || inside(path.resolve(contract.workspace), this.#auditPath)) throw fail("HOST_STATE_INSIDE_WORKSPACE");
    this.#read = new ScopedFileBroker({ version: 1, workspace: contract.workspace, readFiles: contract.readFiles, expiresAt: contract.expiresAt }, { guardPath: readGuardPath, auditPath });
    this.#spawn = spawn; this.#authorize = authorizeCommit;
  }
  get state() { return this.#state; }
  #active() {
    if (this.#state !== "OPEN") throw fail(this.#state === "CANCELLED" ? "CANCELLED" : "BROKER_CLOSED");
    if (Date.now() >= Date.parse(this.#contract.expiresAt)) throw fail("CONTRACT_EXPIRED");
  }
  cancel() { if (this.#state === "OPEN") { this.#changes.clear(); this.#state = "CANCELLED"; this.#read.cancel(); } }
  #entry(file) {
    const p = relativePath(file); const entry = this.#manifest.get(p);
    if (!entry) throw fail("PATH_NOT_WRITABLE"); return entry;
  }
  #view(file) {
    const p = relativePath(file), staged = this.#changes.get(p);
    if (staged) {
      if (staged.operation === "delete") throw fail("FILE_STAGED_DELETED");
      const data = Buffer.from(staged.dataBase64, "base64");
      return { path: p, text: data.toString("utf8"), sha256: hash(data), bytes: data.length, staged: true };
    }
    return this.#read.read(p);
  }
  #native(changes, decision) {
    this.#active();
    const result = this.#spawn(this.#guardPath, [], { shell: false, windowsHide: true, encoding: "utf8", maxBuffer: 2 * 1048576,
      timeout: Math.max(1, Math.min(10000, Date.parse(this.#contract.expiresAt) - Date.now())),
      input: JSON.stringify({ version: 1, root: path.resolve(this.#contract.workspace), changes, expiresAt: this.#contract.expiresAt }) + "\n" + JSON.stringify({ decision }) + "\n" });
    if (result.error) throw fail(result.error.code === "ETIMEDOUT" ? "WRITE_GUARD_TIMEOUT" : "WRITE_GUARD_UNAVAILABLE");
    let messages; try { messages = result.stdout.trim().split(/\r?\n/).map(JSON.parse); } catch { throw fail("WRITE_GUARD_PROTOCOL_ERROR"); }
    const final = messages.at(-1);
    if (result.status !== 0 || final?.ok !== true || final.state !== (decision === "COMMIT" ? "COMMITTED" : "ABORTED"))
      throw fail(/^[A-Z_]+$/.test(final?.code || "") ? final.code : "WRITE_GUARD_FAILED");
    const expected = changes.map(c => ({ path: c.path, operation: c.operation, beforeHash: c.expectedHash,
      afterHash: c.operation === "write" ? hash(Buffer.from(c.dataBase64, "base64")) : null, bytes: Buffer.from(c.dataBase64, "base64").length }));
    if (messages.length !== 2 || messages[0]?.state !== "PREPARED" || messages[0]?.backend !== "NTFS_TXF_EXPERIMENTAL"
      || JSON.stringify(messages[0].changes) !== JSON.stringify(expected)
      || (decision === "COMMIT" && (final.handleVerified !== true || JSON.stringify(final.changes) !== JSON.stringify(expected)))) throw fail("WRITE_GUARD_INTEGRITY_ERROR");
    return expected;
  }
  #audit(record) { fs.appendFileSync(this.#auditPath, JSON.stringify({ at: new Date().toISOString(), contractHash: this.contractHash, ...record }) + "\n"); }
  callTool(name, args) {
    const auditId = crypto.randomUUID(); let result;
    try {
      this.#active();
      if (!TOOLS.includes(name)) throw fail("TOOL_NOT_ALLOWED");
      if (name === "write_file" || name === "delete_file") {
        if (this.#manifest.size === 0) throw fail("TOOL_NOT_ALLOWED");
        keys(args, name === "write_file" ? ["path", "text", "expectedHash"] : ["path", "expectedHash"]);
        const entry = this.#entry(args.path);
        if (!validHash(args.expectedHash)) throw fail("INVALID_HASH");
        const old = this.#changes.get(entry.path);
        const currentHash = old ? (old.operation === "delete" ? null : hash(Buffer.from(old.dataBase64, "base64"))) : entry.expectedHash;
        if (args.expectedHash !== currentHash) throw fail("HASH_CONFLICT");
        if (name === "delete_file" && (!entry.allowDelete || currentHash === null)) throw fail("DELETE_NOT_ALLOWED");
        if (name === "write_file" && (typeof args.text !== "string" || Buffer.byteLength(args.text, "utf8") > 131072
          || Buffer.from(args.text, "utf8").toString("utf8") !== args.text)) throw fail("INVALID_TEXT");
        const change = { operation: name === "write_file" ? "write" : "delete", path: entry.path, expectedHash: entry.expectedHash,
          dataBase64: name === "write_file" ? Buffer.from(args.text).toString("base64") : "" };
        const candidates = new Map(this.#changes);
        // Creating and then deleting a newly staged file is a net no-op.
        if (change.operation === "delete" && change.expectedHash === null) candidates.delete(entry.path); else candidates.set(entry.path, change);
        if ([...candidates.values()].reduce((sum, c) => sum + Buffer.from(c.dataBase64, "base64").length, 0) > 1048576) throw fail("BATCH_TOO_LARGE");
        this.#audit({ auditId, phase: "ATTEMPT", tool: name, path: entry.path, beforeHash: currentHash, proposedHash: name === "write_file" ? hash(Buffer.from(args.text)) : null });
        if (candidates.size) this.#native([...candidates.values()], "ABORT");
        this.#active(); this.#changes = candidates;
        result = { ok: true, auditId, path: entry.path, staged: true, applied: false, sha256: name === "write_file" ? hash(Buffer.from(args.text)) : null };
      } else if (name === "read_file") { keys(args, ["path"]); result = { ok: true, auditId, ...this.#view(args.path) }; }
      else {
        keys(args, name === "list_files" ? ["directory"] : ["query"], name === "list_files" ? [] : ["query"]);
        const directory = name === "list_files" ? relativePath(args.directory ?? ".", true) : ".";
        if (name === "search_text" && (typeof args.query !== "string" || !args.query || args.query.length > 256 || /[\x00-\x1f]/.test(args.query))) throw fail("INVALID_QUERY");
        const names = [...new Set([...this.#contract.readFiles, ...this.#changes.keys()])].filter(p => this.#changes.get(p)?.operation !== "delete" && (directory === "." || p.startsWith(directory + "/")));
        const files = names.map(p => this.#view(p));
        if (name === "list_files") result = { ok: true, auditId, files: files.map(({ path: p, sha256, bytes }) => ({ path: p, sha256, bytes })) };
        else {
          const matches = [];
          for (const file of files) file.text.split(/\r?\n/).forEach((line, i) => { if (line.includes(args.query) && matches.length < 101) matches.push({ path: file.path, line: i + 1, text: line.slice(0, 1000) }); });
          result = { ok: true, auditId, matches: matches.slice(0, 100), truncated: matches.length > 100 };
        }
      }
    } catch (error) { result = { ok: false, auditId, code: error.code || "BROKER_ERROR" }; }
    this.#audit({ auditId, phase: "RESULT", tool: TOOLS.includes(name) ? name : "UNKNOWN", allowed: result.ok, code: result.code || null,
      ...(result.sha256 ? { sha256: result.sha256 } : {}) });
    return result;
  }
  // Host-only entry point; deliberately not in listTools or tools/call.
  commit() {
    this.#active();
    if (this.#manifest.size === 0) throw fail("READ_ONLY_CONTRACT");
    if (typeof this.#authorize !== "function") throw fail("HOST_COMMIT_APPROVAL_REQUIRED");
    const evidence = this.#authorize(Object.freeze({ runId: this.#contract.runId, taskId: this.#contract.taskId, contractHash: this.contractHash }));
    if (!object(evidence) || evidence.runId !== this.#contract.runId || evidence.taskId !== this.#contract.taskId
      || evidence.contractHash !== this.contractHash || ["trustedTerminal", "schemaValid", "semanticPass", "toolPolicyPass", "authReady", "cleanupComplete", "noResidualProcesses"].some(k => evidence[k] !== true)) throw fail("HOST_RESULT_NOT_ACCEPTED");
    this.#active();
    this.#audit({ phase: "COMMIT_INTENT", changes: this.changeManifest() });
    try {
      const changes = this.#changes.size ? this.#native([...this.#changes.values()], "COMMIT") : [];
      this.#state = "COMMITTED";
      this.#audit({ phase: "COMMITTED", changes });
      this.#changes.clear(); return { ok: true, state: this.#state, changes };
    } catch (error) {
      // Lost receipt/audit can be ambiguous after commit: never retry automatically.
      if (this.#state !== "COMMITTED") this.#state = "COMMIT_FAILED_OR_UNKNOWN";
      throw error;
    }
  }
  changeManifest() { return [...this.#changes.values()].map(c => ({ path: c.path, operation: c.operation, beforeHash: c.expectedHash, afterHash: c.operation === "write" ? hash(Buffer.from(c.dataBase64, "base64")) : null })); }
  pendingForHost() { return { version: 1, contractHash: this.contractHash, changes: structuredClone([...this.#changes.values()]) }; }
  listTools() {
    const base = this.#read.listTools();
    if (this.#manifest.size === 0) return base;
    const schema = props => ({ type: "object", properties: props, required: Object.keys(props), additionalProperties: false });
    return [...base,
      { name: "write_file", description: "Stage UTF-8 text for an exact Host-writable path. Does not commit. expectedHash is the current SHA256, or null for an absent file.", inputSchema: schema({ path: { type: "string" }, text: { type: "string" }, expectedHash: { type: ["string", "null"] } }) },
      { name: "delete_file", description: "Stage deletion only if the Host permits it. Does not commit.", inputSchema: schema({ path: { type: "string" }, expectedHash: { type: "string" } }) },
    ];
  }
}
module.exports = { StagedWriteBroker, TOOLS };
