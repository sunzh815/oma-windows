"use strict";
const fs = require("node:fs"), path = require("node:path"), assert = require("node:assert/strict"), crypto = require("node:crypto");
const { listAgyProcesses } = require("../src/agents/integrations/antigravity/state-metadata.js");
const RULES = Object.freeze(["mcp(oma_workspace/read_file)", "mcp(oma_workspace/list_files)", "mcp(oma_workspace/search_text)"]);
const hash = bytes => crypto.createHash("sha256").update(bytes).digest("hex");
function withRules(config) {
  assert.ok(Object.keys(config).every(k => ["colorScheme", "trustedWorkspaces", "permissions"].includes(k)), "Unexpected settings keys; manual safe inspection required");
  const result = structuredClone(config); result.permissions ??= {};
  assert.ok(typeof result.permissions === "object" && !Array.isArray(result.permissions));
  assert.ok(!result.permissions.allow || Array.isArray(result.permissions.allow));
  result.permissions.allow = [...new Set([...(result.permissions.allow || []), ...RULES])];
  return result;
}
async function withTemporaryReadPermissions({ evidenceRoot, approvalNote }, operation) {
  assert.ok(typeof approvalNote === "string" && approvalNote.trim(), "Explicit current approval required");
  assert.deepEqual(await listAgyProcesses(), [], "AGY_PROCESS_BUSY");
  const file = path.join(process.env.USERPROFILE, ".gemini/antigravity-cli/settings.json");
  const before = fs.readFileSync(file), stat = fs.statSync(file), config = JSON.parse(before);
  const temporary = withRules(config);
  // Serialize normally: a root-key replacer would silently drop nested permission keys.
  const sorted = Object.fromEntries(Object.entries(temporary).sort(([a], [b]) => a.localeCompare(b)));
  const actual = Buffer.from(JSON.stringify(sorted, null, 2) + "\n");
  fs.mkdirSync(evidenceRoot, { recursive: true });
  fs.writeFileSync(path.join(evidenceRoot, "settings-before.json"), before, { flag: "wx" });
  const receipt = { approvalNote, rules: RULES, beforeHash: hash(before), temporaryHash: hash(actual), originalMtimeUtc: stat.mtime.toISOString(), registryApproved: false };
  const record = () => fs.writeFileSync(path.join(evidenceRoot, "permission-transaction.json"), JSON.stringify(receipt, null, 2));
  record();
  assert.equal(hash(fs.readFileSync(file)), receipt.beforeHash);
  fs.writeFileSync(file, actual);
  try { return await operation(receipt); }
  finally {
    try {
      assert.deepEqual(JSON.parse(fs.readFileSync(file)), temporary, "Concurrent semantic settings change; do not overwrite");
      fs.writeFileSync(file, before); fs.utimesSync(file, stat.atime, stat.mtime);
      receipt.afterHash = hash(fs.readFileSync(file));
      receipt.restored = receipt.afterHash === receipt.beforeHash && fs.statSync(file).mtime.toISOString() === receipt.originalMtimeUtc;
    } catch (error) { receipt.restored = false; receipt.restoreError = error.message; }
    record(); assert.equal(receipt.restored, true, "SETTINGS_RESTORE_BLOCKED");
  }
}
module.exports = { withTemporaryReadPermissions, withRules, RULES };
