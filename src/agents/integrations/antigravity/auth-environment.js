"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { summarizeArgv } = require("./runtime-signals.js");

const PATH_KEYS = ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP"];

function pathState(candidate) {
  if (!candidate) return { path: null, exists: false, readable: false };
  try {
    const stat = fs.statSync(candidate);
    fs.accessSync(candidate, fs.constants.R_OK);
    return { path: candidate, exists: stat.isDirectory(), readable: stat.isDirectory() };
  } catch {
    return { path: candidate, exists: false, readable: false };
  }
}

function windowsIdentity() {
  const identity = { username: os.userInfo().username, sid: null, sidStatus: "NOT_AVAILABLE" };
  if (process.platform !== "win32") return identity;
  try {
    const output = execFileSync("whoami.exe", ["/user", "/fo", "csv", "/nh"], { encoding: "utf8", windowsHide: true, timeout: 3_000 }).trim();
    const fields = output.replace(/^"|"$/g, "").split('","');
    if (fields.length >= 2 && /^S-1-/i.test(fields[1])) {
      identity.username = fields[0];
      identity.sid = fields[1];
      identity.sidStatus = "AVAILABLE";
    }
  } catch {
    identity.sidStatus = "NOT_AVAILABLE";
  }
  return identity;
}

function pathSummary(value) {
  const entries = String(value || "").split(path.delimiter).map((item) => item.trim()).filter(Boolean);
  return {
    present: Boolean(value),
    entryCount: entries.length,
    fingerprint: crypto.createHash("sha256").update(entries.join(path.delimiter)).digest("hex"),
  };
}

function knownStateDirectories(environment) {
  const candidates = [
    environment.APPDATA && path.join(environment.APPDATA, "Antigravity"),
    environment.APPDATA && path.join(environment.APPDATA, "Antigravity IDE"),
    environment.APPDATA && path.join(environment.APPDATA, "agy"),
    environment.LOCALAPPDATA && path.join(environment.LOCALAPPDATA, "Antigravity"),
    environment.USERPROFILE && path.join(environment.USERPROFILE, ".agy"),
    environment.HOME && path.join(environment.HOME, ".agy"),
  ].filter(Boolean);
  return [...new Set(candidates.map((candidate) => path.resolve(candidate)))].map(pathState);
}

/**
 * Produces a deliberately non-secret launch snapshot. It never serializes the
 * full environment, credential files, cookies, tokens, or authorization URLs.
 */
function snapshotAuthEnvironment(options = {}) {
  const environment = options.env || process.env;
  const variables = Object.fromEntries(PATH_KEYS.map((key) => [key, environment[key] || null]));
  return {
    capturedAt: new Date().toISOString(),
    platform: process.platform,
    user: options.identity || windowsIdentity(),
    cwd: path.resolve(options.cwd || process.cwd()),
    executable: options.executable || null,
    argv: summarizeArgv(options.argv),
    variables,
    launchPolicy: { autoUpdateDisabled: environment.AGY_CLI_DISABLE_AUTO_UPDATE === "true" },
    path: pathSummary(environment.PATH),
    knownAgyStateDirectories: knownStateDirectories(environment),
    credentialStore: {
      access: "NOT_OBSERVABLE_WITHOUT_READING_CREDENTIALS",
      sameUserContext: "COMPARE_USER_FIELDS",
    },
    sandbox: options.sandbox || { cliSandbox: false, filesystemIsolation: "NOT_OBSERVED" },
  };
}

function equal(left, right) { return left === right; }

function diffAuthEnvironments(manual, oma) {
  const variables = Object.fromEntries(PATH_KEYS.map((key) => [key, {
    manual: manual?.variables?.[key] || null,
    oma: oma?.variables?.[key] || null,
    matches: equal(manual?.variables?.[key] || null, oma?.variables?.[key] || null),
  }]));
  const pathComparison = {
    manual: manual?.path || null,
    oma: oma?.path || null,
    matches: equal(manual?.path?.fingerprint || null, oma?.path?.fingerprint || null),
  };
  const user = {
    manual: manual?.user || null,
    oma: oma?.user || null,
    usernameMatches: equal(manual?.user?.username || null, oma?.user?.username || null),
    sidMatches: manual?.user?.sid && oma?.user?.sid ? equal(manual.user.sid, oma.user.sid) : "NOT_OBSERVABLE",
  };
  const matches = Object.values(variables).every((entry) => entry.matches) && pathComparison.matches && user.usernameMatches && user.sidMatches !== false;
  return { variables, path: pathComparison, user, environmentClassification: matches ? "AUTH_ENV_MATCH" : "AUTH_ENV_MISMATCH" };
}

/**
 * A PATH/HOME variation is recorded, but does not alone prove the signed-in
 * Windows session changed. This gate is deliberately narrower than the full
 * environment diff: it protects the user identity and profile roots that
 * authentication state can actually depend on.
 */
function evaluateAuthSessionContext(manual, oma) {
  const diff = diffAuthEnvironments(manual, oma);
  const requiredVariables = ["USERPROFILE", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP"];
  const requiredMatch = requiredVariables.every((key) => diff.variables[key]?.matches);
  const identityMatch = diff.user.usernameMatches && diff.user.sidMatches !== false;
  const executableMatch = !manual?.executable || !oma?.executable || manual.executable === oma.executable;
  const nonCriticalDifferences = ["HOME", "PATH"].filter((key) => key === "PATH" ? !diff.path.matches : !diff.variables[key]?.matches);
  return { status: requiredMatch && identityMatch && executableMatch ? "AUTH_ENV_MATCH" : "AUTH_ENV_MISMATCH", requiredVariables, identityMatch, executableMatch, nonCriticalDifferences, fullEnvironmentDiff: diff };
}

module.exports = { PATH_KEYS, diffAuthEnvironments, evaluateAuthSessionContext, snapshotAuthEnvironment, windowsIdentity };
