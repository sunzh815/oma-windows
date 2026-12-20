"use strict";
const { spawnSync } = require("node:child_process");
const { resolveAgyEnvironment } = require("./runtime-signals.js");

function inspectCliFlags(executable, run = spawnSync) {
  const result = run(executable, ["--help"], { env: resolveAgyEnvironment(), encoding: "utf8", windowsHide: true, timeout: 10000, maxBuffer: 1024 * 1024 });
  if (result.error || result.status !== 0) throw new Error(`AGY_HELP_FAILED:${result.error?.code || result.status}`);
  const output = `${result.stdout || ""}\n${result.stderr || ""}`;
  const flags = [...new Set((output.match(/--[a-z0-9_-]+/gi) || []).map(f => f.toLowerCase()))];
  if (!flags.length) throw new Error("AGY_HELP_EMPTY");
  return {
    rawFlagCount: flags.length, flags,
    stdoutBytes: Buffer.byteLength(result.stdout || ""), stderrBytes: Buffer.byteLength(result.stderr || ""),
    hasDisableToolsFlag: flags.some(f => /^(--disable-tools|--allowed-tools|--tools|--filter-tools)$/.test(f)),
    hasBuiltinToolSuppression: flags.some(f => /^(--no-builtin|--disable-builtin)$/.test(f)),
    hasMcpFlag: /\bmcp\b/i.test(output), hasSandboxFlag: flags.includes("--sandbox"),
    hasCustomAgentFlag: flags.includes("--agent"),
    toolIsolation: "UNPROVEN", // CLI discovery is not an enforcement test.
  };
}
module.exports = { inspectCliFlags };
