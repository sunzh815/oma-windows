"use strict";

const fs = require("node:fs");
const path = require("node:path");
const {createHash} = require("node:crypto");
const {isDeepStrictEqual: same} = require("node:util");
const {bindConfigurationToProfile, configurationBinding} = require("./acp-adapter");

const root = path.resolve(__dirname, "../../../..");
const registryPath = path.join(root, "agents/registry.json");
const rebindPath = path.join(root, "work/approvals/agy-acp-runtime-rebind.json");
const prefix = "src/agents/integrations/antigravity/";
const sourceFiles = ["acp-client", "acp-adapter", "acp-runtime-rebind", "acp-read-host-grant",
  "acp-read-release-proof", "bounded-review-grant", "acp-worker-release"].map(file => prefix + file + ".js");
const capabilityNames = Object.freeze(["filesystem_read", "filesystem_write", "coding", "repo_analysis",
  "persistent_session", "review", "tool_free_review"]);
const digest = bytes => createHash("sha256").update(bytes).digest("hex");

// An operator may carry forward existing scopes to a specific operational
// runtime. The original approvals and qualification records remain required.
function readRuntimeRebind() {
  try {
    const info = fs.lstatSync(rebindPath);
    if (!info.isFile() || info.nlink !== 1 || info.size > 65536 || fs.realpathSync(rebindPath) !== rebindPath) return null;
    const bytes = fs.readFileSync(rebindPath);
    const release = JSON.parse(bytes);
    const route = JSON.parse(fs.readFileSync(registryPath)).agents.antigravity.runtime.textRoute;
    if (release.schemaVersion !== 1 || release.approval?.authority !== "user" ||
        release.approval.kind !== "EXISTING_SCOPE_RUNTIME_REBIND" ||
        !same(release.approval.capabilities, capabilityNames) ||
        route.transport !== "acp" || release.profile !== route.profile ||
        !same(release.configBinding, route.configBinding) ||
        !same(bindConfigurationToProfile(configurationBinding(), route.profile), route.configBinding) ||
        !same(Object.keys(release.sourceHashes).sort(), [...sourceFiles].sort()) ||
        !sourceFiles.every(name => digest(fs.readFileSync(path.join(root, name))) === release.sourceHashes[name])) return null;
    return {...release, revision:digest(bytes)};
  } catch { return null; }
}

module.exports = {readRuntimeRebind, registryPath, rebindPath, capabilityNames, sourceFiles};
