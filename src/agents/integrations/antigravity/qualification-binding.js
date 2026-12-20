"use strict";
const fs = require("node:fs");
const crypto = require("node:crypto");
function sameRuntime(left, right) {
  return Boolean(left && right && typeof left.executable === "string" && left.executable === right.executable
    && (left.runtimeVersion || left.version) && (left.runtimeVersion || left.version) === (right.runtimeVersion || right.version)
    && left.runtimeFingerprint && left.runtimeFingerprint === right.runtimeFingerprint);
}
function binaryStillBound(identity) {
  try { return identity.runtimeFingerprint === `sha256:${crypto.createHash("sha256").update(fs.readFileSync(identity.executable)).digest("hex")}`; }
  catch { return false; }
}
module.exports = { sameRuntime, binaryStillBound };
