"use strict";

const path = require("node:path");
const crypto = require("node:crypto");
const { relativePath } = require("./scoped-file-broker");
const { workspaceCallDigest: readWriteDigest } = require("../../../../scripts/agy-acp-workspace-hook");
const TOOLS = ["read_file", "list_files", "search_text", "write_file", "delete_file"];
function workspaceCallDigest(serverName, operation, args) {
  if (operation === "read_file" || operation === "write_file") return readWriteDigest(serverName, operation, args);
  const keys = { list_files: ["directory"], search_text: ["query"], delete_file: ["path", "expectedHash"] }[operation];
  if (!Array.isArray(keys) || !args || typeof args !== "object" || Array.isArray(args)
      || Object.keys(args).some(k => k !== "toolSummary" && !keys.includes(k))
      || (operation !== "list_files" && !keys.every(k => Object.hasOwn(args,k)))
      || (args.toolSummary !== undefined && (typeof args.toolSummary !== "string" || args.toolSummary.length > 2048))) throw Error("INVALID_TOOL_ARGUMENTS");
  const normalized = Object.fromEntries(keys.filter(k => Object.hasOwn(args,k)).map(k => [k,args[k]]));
  return crypto.createHash("sha256").update(JSON.stringify([serverName,operation,normalized])).digest("hex");
}

function contractOperations(contract, serverName, { verifiedRead, onDenied, overlay = new Map(), allowedOperations = ["read_file","write_file"], maxFileBytes = 131072 } = {}) {
  if (!contract || contract.version !== 1 || !path.isAbsolute(contract.workspace || "")
      || !Array.isArray(contract.readFiles) || contract.readFiles.length > 128
      || !Array.isArray(contract.writeFiles) || contract.writeFiles.length > 32
      || !Number.isSafeInteger(maxFileBytes) || maxFileBytes < 1 || maxFileBytes > 131072 || !Array.isArray(allowedOperations)
      || !allowedOperations.length || allowedOperations.some(op=>!TOOLS.includes(op)) || new Set(allowedOperations).size !== allowedOperations.length) throw Error("INVALID_FILE_CONTRACT");
  const reads = new Set(contract.readFiles.map(file => {
    if (relativePath(file) !== file) throw Error("INVALID_READ_GRANT");
    return file;
  }));
  const writes = new Map(contract.writeFiles.map(grant => {
    if (!grant || relativePath(grant.path) !== grant.path || typeof grant.allowDelete !== "boolean"
        || Object.keys(grant).sort().join(",") !== "allowDelete,expectedHash,path"
        || (grant.expectedHash !== null && !(reads.has(grant.path) && /^[0-9a-f]{64}$/.test(grant.expectedHash)))) throw Error("INVALID_WRITE_GRANT");
    return [grant.path, {...grant}];
  }));
  if (new Set([...reads].map(p => p.toLowerCase())).size !== contract.readFiles.length
      || new Set([...writes.keys()].map(p => p.toLowerCase())).size !== contract.writeFiles.length
      || new Set([...reads, ...writes.keys()].map(s => s.toLowerCase())).size !== new Set([...reads, ...writes.keys()]).size) throw Error("DUPLICATE_FILE_GRANT");

  // Both PreToolUse and ACP request_permission use these exact operation validators.
  // The latter can also demand an independent, prior successful read receipt.
  const current = file => overlay.has(file) ? overlay.get(file) : writes.get(file)?.expectedHash;
  function versionRejection(a) {
    if (!writes.has(a.path)) return "WRITE_PATH_NOT_GRANTED";
    const version = current(a.path);
    if (a.expectedHash !== version) return "EXPECTED_HASH_MISMATCH";
    if (version !== null && !overlay.has(a.path) && verifiedRead && verifiedRead(a.path, version) !== true) return "PRIOR_READ_UNVERIFIED";
    return null;
  }
  function deny(code) {
    onDenied?.(code);
    return false;
  }
  const operations = {
    read_file(args) {
      try {
        workspaceCallDigest(serverName, "read_file", args);
        return (reads.has(args.path) || writes.has(args.path) && overlay.has(args.path)) && (!overlay.has(args.path) || overlay.get(args.path) !== null);
      } catch { return false; }
    },
    write_file(args) {
      try {
        workspaceCallDigest(serverName, "write_file", args);
      } catch { return deny("INVALID_WRITE_ARGUMENTS"); }
      try {
        const code = versionRejection(args);
        if (code) return deny(code);
        if (typeof args.text !== "string") return deny("INVALID_WRITE_ARGUMENTS");
        if (Buffer.byteLength(args.text) > maxFileBytes) return deny("WRITE_SIZE_LIMIT");
        if (Buffer.from(args.text).toString("utf8") !== args.text) return deny("INVALID_WRITE_UTF8");
        return true;
      } catch { return deny("WRITE_STATE_UNVERIFIED"); }
    },
    delete_file(a) {
      try { workspaceCallDigest(serverName,"delete_file",a);
        return writes.get(a.path)?.allowDelete === true && typeof a.expectedHash === "string" && !versionRejection(a);
      } catch { return false; }
    },
    list_files(a) {
      try {
        workspaceCallDigest(serverName,"list_files",a);
        return a.directory === undefined || relativePath(a.directory,true) === a.directory;
      } catch { return false; }
    },
    search_text(a) {
      try {
        workspaceCallDigest(serverName,"search_text",a);
        return typeof a.query === "string" && a.query.length > 0 && a.query.length <= 256 && !/[\x00-\x1f]/.test(a.query);
      } catch { return false; }
    },
  };
  return Object.fromEntries(allowedOperations.map(op=>[op,operations[op]]));
}

function overlayFromBrokerAudit(contract, rows) {
  const digest = crypto.createHash("sha256").update(JSON.stringify(contract)).digest("hex");
  const allowed = new Map(contract.writeFiles.map(e => [e.path,e]));
  const states = new Map(), attempts = new Map(), settled = new Set();
  for (const row of rows) {
    if (row.phase !== "ATTEMPT" && row.phase !== "RESULT") continue;
    if (row.contractHash !== digest || typeof row.auditId !== "string" || settled.has(row.auditId)) throw Error("UNBOUND_BROKER_RECEIPT");
    if (!["write_file","delete_file"].includes(row.tool)) continue;
    if (row.phase === "ATTEMPT") {
      if (attempts.has(row.auditId) || !allowed.has(row.path)) throw Error("UNBOUND_BROKER_ATTEMPT");
      attempts.set(row.auditId,row); continue;
    }
    settled.add(row.auditId);
    if (!row.allowed) continue;
    const attempt = attempts.get(row.auditId), grant = allowed.get(attempt?.path);
    const next = row.tool === "delete_file" ? null : row.sha256;
    if (!grant || attempt.tool !== row.tool || attempt.proposedHash !== next
        || (next === null ? row.tool !== "delete_file" || !grant.allowDelete : !/^[a-f0-9]{64}$/.test(next))
        || (states.has(grant.path) ? states.get(grant.path) : grant.expectedHash) !== attempt.beforeHash) throw Error("UNBOUND_BROKER_RECEIPT");
    states.set(grant.path,next);
  }
  return states;
}
module.exports = { contractOperations, workspaceCallDigest, overlayFromBrokerAudit, TOOLS };
