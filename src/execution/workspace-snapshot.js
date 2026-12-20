"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { isPathInside, isProtectedWorkerPath } = require("./workspace-contract.js");

function snapshotWorkspace(root, { maxFiles = 2_000, maxBytes = 32 * 1024 * 1024, rejectSymlinks = true, rejectProtected = false, errorPrefix = "WORKER" } = {}) {
  const workspace = path.resolve(root);
  function violation(code, message) { return Object.assign(new Error(message), { code: `${errorPrefix}_${code}` }); }
  const files = new Map();
  const directories = new Set([""]);
  let bytes = 0;
  function visit(directory) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name);
      if (!isPathInside(workspace, absolute)) throw violation("WORKSPACE_ESCAPE", "Workspace entry resolves outside the controlled root");
      const relative = path.relative(workspace, absolute).split(path.sep).join("/");
      const stat = fs.lstatSync(absolute);
      if (rejectProtected && isProtectedWorkerPath(relative)) throw violation("WORKSPACE_PROTECTED", `Protected path in the supplied workspace: ${relative}`);
      if (stat.isSymbolicLink() || stat.isFile() && stat.nlink > 1) {
        if (rejectSymlinks) throw violation("WORKSPACE_SYMLINK", `Symbolic links are not allowed in a writable workspace: ${relative}`);
        files.set(relative, { type: "symlink" });
        continue;
      }
      if (stat.isDirectory()) { directories.add(relative); visit(absolute); continue; }
      if (!stat.isFile()) throw violation("WORKSPACE_SPECIAL_FILE", `Special files are not allowed in a writable workspace: ${relative}`);
      if (files.size >= maxFiles) throw violation("WORKSPACE_SNAPSHOT_LIMIT", `Writable workspace exceeds ${maxFiles} files`);
      if (stat.size > maxBytes - bytes) throw violation("WORKSPACE_SNAPSHOT_LIMIT", `Writable workspace exceeds ${maxBytes} snapshot bytes`);
      const content = fs.readFileSync(absolute);
      bytes += content.length;
      if (bytes > maxBytes) throw violation("WORKSPACE_SNAPSHOT_LIMIT", `Writable workspace exceeds ${maxBytes} snapshot bytes`);
      files.set(relative, { type: "file", hash: crypto.createHash("sha256").update(content).digest("hex"), content, mode: stat.mode });
    }
  }
  visit(workspace);
  return { root: workspace, files, directories, bytes };
}

function changedWorkspaceFiles(before, after) {
  const paths = new Set([...before.files.keys(), ...after.files.keys()]);
  return [...paths].filter((relative) => {
    const left = before.files.get(relative); const right = after.files.get(relative);
    return !left || !right || left.type !== right.type || left.hash !== right.hash;
  }).sort();
}

module.exports = { snapshotWorkspace, changedWorkspaceFiles };
