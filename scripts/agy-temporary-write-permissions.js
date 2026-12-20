"use strict";
const fs = require("node:fs"), path = require("node:path"), crypto = require("node:crypto"), assert = require("node:assert/strict");
const { listAgyProcesses } = require("../src/agents/integrations/antigravity/state-metadata.js");
const { acquireContextLock } = require("../src/agents/integrations/antigravity/read-production.js");
const RULES = Object.freeze(["read_file", "list_files", "search_text", "write_file", "delete_file"].map(x => `mcp(oma_workspace/${x})`));
const hash = bytes => crypto.createHash("sha256").update(bytes).digest("hex");
function withRules(config) {
  assert.ok(config && typeof config === "object" && !Array.isArray(config));
  assert.ok(Object.keys(config).every(k => ["colorScheme", "trustedWorkspaces", "permissions"].includes(k)), "Unexpected settings keys");
  const result = structuredClone(config); result.permissions ??= {};
  assert.ok(result.permissions && typeof result.permissions === "object" && !Array.isArray(result.permissions));
  assert.ok(result.permissions.allow === undefined || Array.isArray(result.permissions.allow));
  result.permissions.allow = [...new Set([...(result.permissions.allow || []), ...RULES])]; return result;
}
function serializeTemporary(config) {
  const temporary = withRules(config);
  const sorted = Object.fromEntries(Object.entries(temporary).sort(([a], [b]) => a.localeCompare(b)));
  return Buffer.from(JSON.stringify(sorted, null, 2) + "\n");
}
async function withTemporaryWritePermissions({ root, evidenceRoot, approval }, operation) {
  assert.equal(approval?.experimentalBackend, true, "Experimental backend approval required");
  assert.ok(typeof approval?.temporaryWriteTools === "string" && approval.temporaryWriteTools.trim(), "New exact temporary write-tool approval required");
  const lease = acquireContextLock(path.join(root, "work/runtime/antigravity-auth-context.lock")); let safeRelease = true;
  try {
    assert.deepEqual(await listAgyProcesses(), [], "AGY_PROCESS_BUSY");
    const file = path.join(process.env.USERPROFILE, ".gemini/antigravity-cli/settings.json");
    const before = fs.readFileSync(file), stat = fs.statSync(file), config = JSON.parse(before);
    const temporary = withRules(config);
    // AGY rewrites root keys in lexical order. Match its stable serialization before
    // binding Hook configuration hashes; do not permit semantic drift during a run.
    const actual = serializeTemporary(config);
    fs.mkdirSync(evidenceRoot, { recursive: true });
    fs.writeFileSync(path.join(evidenceRoot, "settings-before.json"), before, { flag: "wx" });
    const receipt = { approval, rules: RULES, beforeHash: hash(before), temporaryHash: hash(actual), originalMtimeUtc: stat.mtime.toISOString(), registryApproved: false };
    const record = () => fs.writeFileSync(path.join(evidenceRoot, "permission-transaction.json"), JSON.stringify(receipt, null, 2)); record();
    assert.equal(hash(fs.readFileSync(file)), receipt.beforeHash); safeRelease = false; fs.writeFileSync(file, actual);
    try { return await operation(receipt); }
    finally {
      try {
        assert.equal(hash(fs.readFileSync(file)), receipt.temporaryHash, "Concurrent settings change; do not overwrite");
        fs.writeFileSync(file, before); fs.utimesSync(file, stat.atime, stat.mtime);
        receipt.afterHash = hash(fs.readFileSync(file)); receipt.restored = receipt.afterHash === receipt.beforeHash && fs.statSync(file).mtime.toISOString() === receipt.originalMtimeUtc;
        receipt.processesClear = (await listAgyProcesses()).length === 0;
        safeRelease = receipt.restored && receipt.processesClear;
      } catch (error) { receipt.restored = false; receipt.restoreError = error.code || "SETTINGS_RESTORE_BLOCKED"; }
      record(); assert.equal(safeRelease, true, "SETTINGS_OR_CLEANUP_RESTORE_BLOCKED");
    }
  } finally { if (safeRelease) lease.release(); }
}
module.exports = { withRules, serializeTemporary, withTemporaryWritePermissions, RULES };
