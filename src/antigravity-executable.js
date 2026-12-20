"use strict";

const fs = require("node:fs");
const path = require("node:path");

class AntigravityExecutableError extends Error {
  constructor(message, checked = []) {
    super(message);
    this.name = "AntigravityExecutableError";
    this.code = "AGY_EXECUTABLE_NOT_FOUND";
    this.checked = checked;
  }
}

function isFile(candidate) {
  try {
    return Boolean(candidate) && fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function pathCandidates(environment) {
  const entries = String(environment.PATH || "").split(path.delimiter).filter(Boolean);
  const names = process.platform === "win32" ? ["agy.exe", "agy"] : ["agy"];
  return entries.flatMap((entry) => names.map((name) => path.join(entry.replace(/^"|"$/g, ""), name)));
}

function commandCandidates(command, environment) {
  const names = process.platform === "win32" && !/\.exe$/i.test(command) ? [`${command}.exe`, command] : [command];
  const candidates = String(environment.PATH || "").split(path.delimiter).filter(Boolean)
    .flatMap((entry) => names.map((name) => path.join(entry.replace(/^"|"$/g, ""), name)));
  if (process.platform === "win32" && environment.LOCALAPPDATA && /^agy(?:\.exe)?$/i.test(command)) {
    candidates.push(path.join(environment.LOCALAPPDATA, "agy", "bin", "agy.exe"));
  }
  return [...new Set(candidates)];
}

/**
 * Resolve a locally installed Antigravity executable without changing PATH.
 * An explicit registry value is authoritative: a bad configured path is an
 * actionable configuration error, not a reason to silently select another CLI.
 */
function resolveAntigravityExecutable(options = {}) {
  const environment = options.env || process.env;
  const checked = [];
  const explicit = options.registryExecutable;

  if (typeof explicit === "string" && explicit.trim()) {
    const configured = explicit.trim();
    const pathLike = path.isAbsolute(configured) || configured.includes("/") || configured.includes("\\");
    const candidates = pathLike ? [path.resolve(configured)] : commandCandidates(configured, environment);
    for (const candidate of candidates) {
      checked.push(candidate);
      if (isFile(candidate)) return { executable: candidate, source: pathLike ? "registry" : "registry-command" };
    }
    throw new AntigravityExecutableError(`Configured Antigravity executable was not found: ${configured}`, checked);
  }

  for (const candidate of pathCandidates(environment)) {
    checked.push(candidate);
    if (isFile(candidate)) return { executable: candidate, source: "path" };
  }

  if (process.platform === "win32") {
    const localAppData = environment.LOCALAPPDATA;
    if (localAppData) {
      const candidate = path.join(localAppData, "agy", "bin", "agy.exe");
      checked.push(candidate);
      if (isFile(candidate)) return { executable: candidate, source: "localappdata" };
    }
  }

  throw new AntigravityExecutableError("Unable to resolve the Antigravity executable.", checked);
}

module.exports = { AntigravityExecutableError, commandCandidates, resolveAntigravityExecutable };
