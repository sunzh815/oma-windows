"use strict";

const fs = require("node:fs");
const { createHash } = require("node:crypto");
const { configurationBinding, TEXT_PROFILE } = require("./acp-adapter");
const { VERSION, FINGERPRINT } = require("./adaptive-acp-client");

const configKey = "config/config.json";
const digest = bytes => "sha256:" + createHash("sha256").update(bytes).digest("hex");

// The CLI can materialize an explicit billing opt-out in its shared desktop
// configuration. Recover the exact previously approved bytes before accepting
// that single addition. Unknown keys, formatting changes and duplicate keys
// must never disappear during JSON parsing/canonicalization.
function approvedTextConfigBinding(approved, configProvider = configurationBinding) {
  if (approved?.acpTextProfile?.id !== TEXT_PROFILE.scope.profile ||
      approved?.acpRelease?.version !== VERSION || approved.acpRelease.sha256 !== FINGERPRINT) return approved;
  const prior = approved[configKey];
  if (!prior?.path || !/^sha256:[a-f0-9]{64}$/.test(prior.sha256)) return approved;
  try {
    const observed = configProvider()[configKey];
    if (observed?.path !== prior.path || observed.sha256 === prior.sha256) return approved;
    const bytes = fs.readFileSync(prior.path);
    if (digest(bytes) !== observed.sha256) return approved;
    const config = JSON.parse(bytes.toString("utf8"));
    if (!config?.userSettings || !Object.hasOwn(config.userSettings, "useAiCredits") ||
        config.userSettings.useAiCredits !== false ||
        !bytes.equals(Buffer.from(JSON.stringify(config, null, 2)))) return approved;
    delete config.userSettings.useAiCredits;
    if (digest(JSON.stringify(config, null, 2)) !== prior.sha256) return approved;
    // Keep every other path, hash, runtime and approval property as recorded.
    // The underlying adapter still observes the unmodified bytes around jobs.
    return { ...approved, [configKey]: { ...prior, sha256: observed.sha256 } };
  } catch {
    return approved;
  }
}

module.exports = { approvedTextConfigBinding };
