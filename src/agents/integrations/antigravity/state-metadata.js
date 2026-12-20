"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");

const execFileAsync = promisify(execFile);
const MAX_FILES = 300;
const MAX_HASH_BYTES = 64 * 1024 * 1024;
const EXCLUDED_SEGMENTS = new Set(["bin", "staging", "cache", "code cache", "gpucache", "dawncache", "blob_storage", "logs", "backups", "crashpad"]);
const SENSITIVE_CONTENT_NAMES = /^(cookies|login data|web data)$/i;

function candidateStateRoots(environment = process.env) {
  const candidates = [
    environment.APPDATA && path.join(environment.APPDATA, "Antigravity"),
    environment.APPDATA && path.join(environment.APPDATA, "Antigravity IDE"),
    environment.APPDATA && path.join(environment.APPDATA, "agy"),
    environment.LOCALAPPDATA && path.join(environment.LOCALAPPDATA, "Antigravity"),
    environment.USERPROFILE && path.join(environment.USERPROFILE, ".agy"),
    environment.HOME && path.join(environment.HOME, ".agy"),
  ].filter(Boolean);
  return [...new Set(candidates.map((candidate) => path.resolve(candidate)))];
}

function isExcluded(relative) {
  return relative.split(path.sep).some((segment) => EXCLUDED_SEGMENTS.has(segment.toLowerCase()));
}

function safeStat(target) {
  try { return fs.lstatSync(target); } catch { return null; }
}

async function hashFile(target) {
  return new Promise((resolve) => {
    const hash = crypto.createHash("sha256"); const stream = fs.createReadStream(target);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", () => resolve({ hashStatus: "HASH_UNAVAILABLE", sha256: null }));
    stream.on("end", () => resolve({ hashStatus: "HASHED", sha256: hash.digest("hex") }));
  });
}

async function snapshotFile(root, target) {
  const before = safeStat(target);
  const relativePath = path.relative(root, target);
  if (!before) return { path: target, relativePath, exists: false, kind: "missing", sizeBytes: null, mtimeUtc: null, sha256: null, hashStatus: "MISSING", mutatedDuringSnapshot: false };
  if (before.isSymbolicLink()) return { path: target, relativePath, exists: true, kind: "symlink", sizeBytes: null, mtimeUtc: null, sha256: null, hashStatus: "SKIPPED_REPARSE_POINT", mutatedDuringSnapshot: false };
  if (!before.isFile()) return { path: target, relativePath, exists: true, kind: before.isDirectory() ? "directory" : "other", sizeBytes: null, mtimeUtc: null, sha256: null, hashStatus: "NOT_A_FILE", mutatedDuringSnapshot: false };
  const common = { path: target, relativePath, exists: true, kind: "file", sizeBytes: before.size, mtimeUtc: before.mtime.toISOString() };
  if (SENSITIVE_CONTENT_NAMES.test(path.basename(target))) return { ...common, sha256: null, hashStatus: "METADATA_ONLY_SENSITIVE_FILE", mutatedDuringSnapshot: false };
  if (before.size > MAX_HASH_BYTES) return { ...common, sha256: null, hashStatus: "SKIPPED_TOO_LARGE", mutatedDuringSnapshot: false };
  const hashed = await hashFile(target); const after = safeStat(target);
  const mutatedDuringSnapshot = Boolean(after && (after.size !== before.size || after.mtimeMs !== before.mtimeMs));
  return { ...common, ...hashed, mutatedDuringSnapshot };
}

function collectFiles(root, maximum = MAX_FILES) {
  const found = []; const queue = [root];
  while (queue.length && found.length < maximum) {
    const current = queue.shift(); let entries;
    try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
      const target = path.join(current, entry.name); const relative = path.relative(root, target);
      if (isExcluded(relative)) continue;
      const stat = safeStat(target); if (!stat || stat.isSymbolicLink()) { found.push(target); continue; }
      if (stat.isDirectory()) queue.push(target); else found.push(target);
      if (found.length >= maximum) break;
    }
  }
  return found;
}

async function snapshotAgyStateMetadata(options = {}) {
  const roots = options.roots || candidateStateRoots(options.env || process.env); const capturedAt = new Date().toISOString();
  const snapshots = [];
  for (const root of roots) {
    const stat = safeStat(root);
    if (!stat?.isDirectory()) { snapshots.push({ root, exists: Boolean(stat), kind: stat ? "not_directory" : "missing", files: [] }); continue; }
    const files = [];
    for (const target of collectFiles(root, options.maxFiles || MAX_FILES)) files.push(await snapshotFile(root, target));
    snapshots.push({ root, exists: true, kind: "directory", truncated: files.length >= (options.maxFiles || MAX_FILES), files });
  }
  return { capturedAt, roots: snapshots, policy: { metadataOnly: true, excludedSegments: [...EXCLUDED_SEGMENTS], sensitiveFilesHashed: false, maxHashBytes: MAX_HASH_BYTES } };
}

function flatten(snapshot) { return new Map((snapshot?.roots || []).flatMap((root) => root.files.map((file) => [file.path, file]))); }
function diffAgyStateMetadata(before, after) {
  const left = flatten(before); const right = flatten(after); const paths = [...new Set([...left.keys(), ...right.keys()])].sort();
  const changes = paths.map((filePath) => {
    const prior = left.get(filePath) || null; const next = right.get(filePath) || null;
    const changed = !prior || !next || prior.sizeBytes !== next.sizeBytes || prior.mtimeUtc !== next.mtimeUtc || prior.sha256 !== next.sha256 || prior.hashStatus !== next.hashStatus;
    return { path: filePath, before: prior, after: next, changed };
  });
  return { changedFiles: changes.filter((change) => change.changed), unchangedFileCount: changes.filter((change) => !change.changed).length };
}

async function listAgyProcesses({ platform = process.platform, execute = execFileAsync } = {}) {
  if (platform !== "win32") throw Object.assign(new Error("AGY process inventory is unsupported on this platform"), { code: "AGY_PROCESS_INVENTORY_UNSUPPORTED" });
  const command = "$ErrorActionPreference = 'Stop'; $agyItems = @(Get-CimInstance Win32_Process -Filter \"Name = 'agy.exe'\" | ForEach-Object { [pscustomobject]@{ pid = [int]$_.ProcessId; creationDate = $_.CreationDate.ToUniversalTime().ToString('o') } }); ConvertTo-Json -InputObject $agyItems -Compress";
  try {
    const { stdout, stderr } = await execute("powershell.exe", ["-NoProfile", "-Command", command], { windowsHide: true, timeout: 5_000 });
    if (stderr?.trim()) throw new Error("Inventory command reported stderr");
    const values = JSON.parse(stdout);
    if (!Array.isArray(values) || values.some(value => !Number.isInteger(value?.pid) || value.pid <= 0 || typeof value.creationDate !== "string" || !Number.isFinite(Date.parse(value.creationDate)))) throw new Error("Invalid inventory schema");
    return values.map(value => ({ pid: value.pid, creationDate: new Date(value.creationDate).toISOString() }));
  } catch (cause) {
    throw Object.assign(new Error("AGY process inventory could not be verified; refusing to report zero residual processes", { cause }), { code: "AGY_PROCESS_INVENTORY_UNAVAILABLE" });
  }
}

module.exports = { candidateStateRoots, diffAgyStateMetadata, listAgyProcesses, snapshotAgyStateMetadata };
