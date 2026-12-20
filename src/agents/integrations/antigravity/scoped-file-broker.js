"use strict";
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");
const { TextDecoder } = require("node:util");

const TOOLS = Object.freeze(["read_file", "list_files", "search_text"]);
function denied(code) { const error = new Error(code); error.code = code; return error; }
function relativePath(value, allowRoot = false) {
  if (allowRoot && value === ".") return ".";
  if (typeof value !== "string" || value.length > 1024 || !value || /[\x00-\x1f:*?"<>|~]/.test(value) || path.win32.isAbsolute(value)) throw denied("PATH_DENIED");
  const parts = value.replace(/\\/g, "/").split("/");
  if (parts.some(s => !s || s === "." || s === ".." || /[. ]$/.test(s) || /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i.test(s))) throw denied("PATH_DENIED");
  if (parts.some(s => /^(\.git|\.ssh|\.aws|\.azure|\.gemini|\.codex|\.agents|\.config|\.gnupg|credentials?|secrets?)(?:\.|$)/i.test(s)
    || /^\.env(?:\.|$)/i.test(s) || /^\.(npmrc|pypirc)$/i.test(s) || /\.(pem|key|pfx|p12)$/i.test(s))
    || parts.join("/").toLowerCase().endsWith("agents/registry.json")) throw denied("PROTECTED_PATH");
  return parts.join("/");
}
function inside(root, candidate) { const rel = path.relative(root, candidate); return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel)); }
function object(value) { return value && typeof value === "object" && !Array.isArray(value); }
function exactKeys(value, allowed) { if (!object(value) || Object.keys(value).some(k => !allowed.includes(k))) throw denied("INVALID_ARGUMENTS"); }
function digest(value) { return crypto.createHash("sha256").update(value).digest("hex"); }

class ScopedFileBroker {
  constructor(contract, { guardPath, auditPath, spawn = spawnSync } = {}) {
    exactKeys(contract, ["version", "workspace", "readFiles", "maxFileBytes", "expiresAt"]);
    if (contract.version !== 1 || !path.isAbsolute(contract.workspace || "") || !Array.isArray(contract.readFiles) || contract.readFiles.length > 2000) throw denied("INVALID_HOST_CONTRACT");
    this.root = path.resolve(contract.workspace);
    if (this.root === path.parse(this.root).root || fs.lstatSync(this.root).isSymbolicLink() || !fs.statSync(this.root).isDirectory()) throw denied("WORKSPACE_DENIED");
    this.files = contract.readFiles.map(p => relativePath(p));
    if (new Set(this.files.map(p => p.toLowerCase())).size !== this.files.length) throw denied("DUPLICATE_PATH");
    this.maxFileBytes = contract.maxFileBytes ?? 131072;
    this.expiresAt = Date.parse(contract.expiresAt);
    if (!Number.isInteger(this.maxFileBytes) || this.maxFileBytes < 1 || this.maxFileBytes > 1048576 || !Number.isFinite(this.expiresAt)) throw denied("INVALID_HOST_CONTRACT");
    this.guardPath = path.resolve(guardPath || path.join(__dirname, "../../../../work/build/oma-file-guard/oma-file-guard.exe"));
    this.auditPath = path.resolve(auditPath || "");
    if (!auditPath || inside(this.root, this.auditPath) || inside(this.root, this.guardPath)) throw denied("HOST_STATE_INSIDE_WORKSPACE");
    this.spawn = spawn;
    this.contractHash = digest(JSON.stringify(contract));
    this.cancelled = false;
  }
  cancel() { this.cancelled = true; }
  read(relative) {
    this.checkActive();
    const normalized = relativePath(relative);
    // Exact spelling keeps reported paths and Host manifest unambiguous on Windows.
    if (!this.files.includes(normalized)) throw denied("PATH_NOT_ALLOWED");
    const result = this.spawn(this.guardPath, [], { windowsHide: true, shell: false, encoding: "utf8", timeout: Math.max(1, Math.min(5000, this.expiresAt - Date.now())), maxBuffer: 2 * 1048576,
      input: JSON.stringify({ operation: "read", root: this.root, path: normalized, maxBytes: this.maxFileBytes }) });
    if (result.error) throw denied(result.error.code === "ETIMEDOUT" ? "FILE_GUARD_TIMEOUT" : "FILE_GUARD_UNAVAILABLE");
    let response; try { response = JSON.parse(result.stdout); } catch { throw denied("FILE_GUARD_PROTOCOL_ERROR"); }
    if (result.status !== 0 || response.ok !== true || response.handleVerified !== true) throw denied(/^[A-Z_]+$/.test(response.code || "") ? response.code : "FILE_GUARD_FAILED");
    const data = Buffer.from(response.dataBase64 || "", "base64");
    if (data.length > this.maxFileBytes || data.length !== response.bytes || digest(data) !== response.sha256) throw denied("FILE_GUARD_INTEGRITY_ERROR");
    let text; try { text = new TextDecoder("utf-8", { fatal: true }).decode(data); } catch { throw denied("NOT_UTF8_TEXT"); }
    this.checkActive();
    return { path: normalized, text, sha256: response.sha256, bytes: data.length, handleVerified: true };
  }
  checkActive() { if (this.cancelled) throw denied("CANCELLED"); if (Date.now() >= this.expiresAt) throw denied("CONTRACT_EXPIRED"); }
  callTool(name, args) {
    const auditId = crypto.randomUUID(); let result;
    try {
      this.checkActive();
      if (!TOOLS.includes(name)) throw denied("TOOL_NOT_ALLOWED");
      if (name === "read_file") { exactKeys(args, ["path"]); result = this.read(args.path); }
      else if (name === "list_files") {
        exactKeys(args, ["directory"]);
        const directory = relativePath(args.directory ?? ".", true), prefix = directory === "." ? "" : directory + "/";
        const candidates = this.files.filter(f => f.startsWith(prefix));
        // Open each candidate through the same guard. Never leak unlisted directory names.
        const files = candidates.map(f => { this.checkActive(); const entry = this.read(f); return { path: f, bytes: entry.bytes, sha256: entry.sha256 }; });
        result = { files };
      } else {
        exactKeys(args, ["query"]);
        if (typeof args.query !== "string" || !args.query || args.query.length > 256 || /[\x00-\x1f]/.test(args.query)) throw denied("INVALID_QUERY");
        const matches = [], files = []; let truncated = false;
        outer: for (const f of this.files) {
          this.checkActive(); const file = this.read(f);
          files.push({ path: f, sha256: file.sha256, bytes: file.bytes });
          const lines = file.text.split(/\r?\n/);
          for (let i = 0; i < lines.length; i++) if (lines[i].includes(args.query)) {
            if (matches.length === 100) { truncated = true; break outer; }
            matches.push({ path: f, line: i + 1, text: lines[i].slice(0, 1000) });
          }
        }
        result = { matches, truncated, files };
      }
      this.checkActive();
      result = { ok: true, auditId, ...result };
    } catch (error) { result = { ok: false, auditId, code: error.code || "BROKER_ERROR" }; }
    // Do not persist queried text, file bodies, arbitrary paths or tool parameters.
    fs.appendFileSync(this.auditPath, JSON.stringify({ at: new Date().toISOString(), auditId, tool: TOOLS.includes(name) ? name : "UNKNOWN", allowed: result.ok,
      code: result.code || null, contractHash: this.contractHash, argumentKeys: object(args) ? Object.keys(args).filter(k => ["path", "directory", "query"].includes(k)).sort() : [],
      ...(result.sha256 ? { fileHash: result.sha256, bytes: result.bytes } : {}), ...(result.files ? { files: result.files } : {}) }) + "\n");
    return result;
  }
  listTools() {
    const schema = (properties, required = []) => ({ type: "object", properties, required, additionalProperties: false });
    return [
      { name: "read_file", description: "Read an explicitly Host-allowed UTF-8 file within this task workspace.", inputSchema: schema({ path: { type: "string" } }, ["path"]) },
      { name: "list_files", description: "List only Host-allowed files under a relative directory; default is the workspace.", inputSchema: schema({ directory: { type: "string" } }) },
      { name: "search_text", description: "Search a literal string only in Host-allowed text files.", inputSchema: schema({ query: { type: "string" } }, ["query"]) },
    ];
  }
}
module.exports = { ScopedFileBroker, relativePath, TOOLS };
