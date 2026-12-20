"use strict";

const fs = require("node:fs");
const { win32 } = require("node:path");
const { randomUUID } = require("node:crypto");
const { ScopedFileBroker, relativePath } = require("./scoped-file-broker");
const { StagedWriteBroker } = require("./staged-write-broker");

const READ = "fs/read_text_file";
const WRITE = "fs/write_text_file";
function reject(code, rpcCode = -32000) {
  throw Object.assign(new Error(code), { code, rpcCode });
}

function validateParams(params, method) {
  const allowed = method === READ
    ? ["sessionId", "path", "line", "limit", "_meta"]
    : ["sessionId", "path", "content", "_meta"];
  if (!params || typeof params !== "object" || Array.isArray(params)
      || Object.keys(params).some(key => !allowed.includes(key))
      || !Object.hasOwn(params, "sessionId") || !Object.hasOwn(params, "path")
      || (params._meta != null && (typeof params._meta !== "object" || Array.isArray(params._meta)))) {
    reject("INVALID_ARGUMENTS", -32602);
  }
  if (method === WRITE && (!Object.hasOwn(params, "content") || typeof params.content !== "string")) {
    reject("INVALID_ARGUMENTS", -32602);
  }
  if ((params.line != null && (!Number.isSafeInteger(params.line) || params.line < 1))
      || (params.limit != null && (!Number.isSafeInteger(params.limit) || params.limit < 0))) {
    reject("INVALID_ARGUMENTS", -32602);
  }
}

// Keep original line terminators when a caller requests a slice of the file.
function readLines(text, line, limit) {
  if ((line == null || line === 1) && limit == null) return text;
  const start = (line ?? 1) - 1;
  const lines = text.match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g) || [];
  return lines.slice(start, limit == null ? undefined : start + limit).join("");
}

class AcpFileSession {
  #broker;
  #writes;
  #readVersions = new Map();
  #sessionId;
  #prefix;
  #auditPath;
  #closed = false;

  constructor({ sessionId, virtualCwd, contract, auditPath, readGuardPath, writeGuardPath }) {
    if (typeof sessionId !== "string" || !sessionId || sessionId.length > 1024) reject("INVALID_SESSION");
    const dir = typeof virtualCwd === "string" && virtualCwd.replaceAll("/", "\\");
    if (!dir || !/^[a-z]:\\/i.test(dir) || dir.endsWith("\\") || win32.normalize(dir) !== dir) reject("INVALID_VIRTUAL_ROOT");
    relativePath(dir.slice(3));
    this.#prefix = dir + "\\";
    this.#sessionId = sessionId;
    if (typeof auditPath !== "string" || !win32.isAbsolute(auditPath)) reject("INVALID_AUDIT_PATH");
    this.#auditPath = win32.resolve(auditPath);
    if (contract.writeFiles !== undefined) {
      this.#broker = new StagedWriteBroker(contract, { readGuardPath, writeGuardPath, auditPath });
      this.#writes = new Map(contract.writeFiles.map(entry => [relativePath(entry.path), entry.expectedHash]));
    } else {
      this.#broker = new ScopedFileBroker(contract, { guardPath: readGuardPath, auditPath });
    }
  }

  #relative(file) {
    if (typeof file !== "string" || file.length > 32767) reject("PATH_DENIED");
    const request = file.replaceAll("/", "\\");
    if (request.slice(0, this.#prefix.length).toLowerCase() !== this.#prefix.toLowerCase()) reject("PATH_DENIED");
    // Check the raw suffix before any normalization so dot segments are never collapsed.
    return relativePath(request.slice(this.#prefix.length));
  }

  #audit(row) {
    try {
      fs.appendFileSync(this.#auditPath, JSON.stringify({ at: new Date().toISOString(), event: "ACP_FILE_CALLBACK", ...row }) + "\n");
    } catch {
      this.cancel();
      reject("ACP_FILE_AUDIT_UNAVAILABLE");
    }
  }

  #call(name, args) {
    try {
      return this.#broker.callTool(name, args);
    } catch {
      // A missing broker receipt (including an audit failure) invalidates staged changes.
      this.cancel();
      reject("ACP_FILE_BROKER_UNAVAILABLE");
    }
  }

  handle(method, params) {
    const audit = { id: randomUUID(), method: [READ, WRITE].includes(method) ? method : "UNKNOWN" };
    let response;
    try {
      if (this.#closed) reject("CANCELLED");
      if (method !== READ && method !== WRITE) reject("METHOD_NOT_ALLOWED", -32601);
      validateParams(params, method);
      if (params.sessionId !== this.#sessionId) reject("SESSION_MISMATCH");
      const file = this.#relative(params.path);
      let result;
      if (method === READ) {
        result = this.#call("read_file", { path: file });
        audit.brokerAuditId = result.auditId;
        if (!result.ok) reject(result.code);
        const content = readLines(result.text, params.line, params.limit);
        if ((params.line ?? 1) === 1 && content === result.text) this.#readVersions.set(file, result.sha256);
        response = { content };
      } else {
        if (!this.#writes?.has(file)) reject("PATH_NOT_WRITABLE");
        const expectedHash = this.#readVersions.get(file);
        if (expectedHash === undefined && this.#writes.get(file) !== null) reject("FULL_READ_REQUIRED");
        result = this.#call("write_file", { path: file, text: params.content, expectedHash: expectedHash ?? null });
        audit.brokerAuditId = result.auditId;
        if (!result.ok) reject(result.code);
        this.#readVersions.set(file, result.sha256);
        response = {};
      }
      audit.sha256 = result.sha256;
    } catch (error) {
      const code = /^[A-Z_]+$/.test(error.code || "") ? error.code : "ACP_FILE_CALLBACK_FAILED";
      this.#audit({ ...audit, allowed: false, code });
      reject(code, error.rpcCode);
    }
    this.#audit({ ...audit, allowed: true });
    return response;
  }

  // These methods are called by the Host, outside ACP's method dispatcher.
  pendingForHost() { return this.#writes ? this.#broker.pendingForHost() : null; }
  cancel() {
    this.#closed = true;
    this.#broker.cancel();
    this.#readVersions.clear();
  }
}

module.exports = { AcpFileSession };
