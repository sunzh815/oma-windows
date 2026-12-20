"use strict";
const fs = require("node:fs"), path = require("node:path"), crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");
function probeWindowsSandbox({ env = process.env, run = spawnSync, exists = fs.existsSync } = {}) {
  const executable = path.join(env.SystemRoot || "C:\\Windows", "System32/WindowsSandbox.exe");
  // DISM often requires elevation even for reads. CIM exposes the installed component
  // to a normal user. Neither observation establishes guest readiness or cleanup.
  const command = "$ErrorActionPreference='Stop'; try { $f=Get-CimInstance Win32_OptionalFeature -Filter \"Name='Containers-DisposableClientVM'\"; if ($null -eq $f) {throw 'FEATURE_UNKNOWN'}; [pscustomobject]@{FeatureName=$f.Name;InstallState=[int]$f.InstallState;Source='Win32_OptionalFeature'} | ConvertTo-Json -Compress } catch { Write-Output '{\"state\":\"UNKNOWN\"}'; exit 3 }";
  const result = run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], { encoding: "utf8", windowsHide: true, timeout: 5000 });
  let feature; try { feature = JSON.parse(result.stdout); } catch { feature = { state: "UNKNOWN" }; }
  const binaryPresent = exists(executable);
  const installed = feature.Source === "Win32_OptionalFeature" ? feature.InstallState === 1 : feature.State === 2 || feature.State === "Enabled";
  const ready = binaryPresent && result.status === 0 && installed;
  return { executable, binaryPresent, feature, queryExitCode: result.status, ready, guestExecutionVerified: false,
    status: ready ? "AVAILABLE_NOT_QUALIFIED" : "ENVIRONMENT_NOT_READY",
    hostFallbackAllowed: false, changesMade: false };
}
const escapeXml = value => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
function buildSandboxConfiguration({ inputDirectory, outputDirectory, memoryMb = 2048 }) {
  for (const dir of [inputDirectory, outputDirectory]) {
    if (typeof dir !== "string" || !path.win32.isAbsolute(dir) || path.win32.parse(dir).root === dir || /[\x00-\x1f]/.test(dir)) throw new Error("INVALID_SANDBOX_MAPPING");
  }
  const a = path.win32.resolve(inputDirectory), b = path.win32.resolve(outputDirectory);
  const inside = (base, candidate) => { const relative = path.win32.relative(base, candidate); return relative === "" || !relative.startsWith("..") && !path.win32.isAbsolute(relative); };
  if (inside(a, b) || inside(b, a) || !Number.isInteger(memoryMb) || memoryMb < 1024 || memoryMb > 4096) throw new Error("INVALID_SANDBOX_MAPPING");
  return `<Configuration>\n<VGpu>Disable</VGpu><Networking>Disable</Networking><AudioInput>Disable</AudioInput><VideoInput>Disable</VideoInput><PrinterRedirection>Disable</PrinterRedirection><ClipboardRedirection>Disable</ClipboardRedirection>\n<MemoryInMB>${memoryMb}</MemoryInMB>\n<MappedFolders>\n<MappedFolder><HostFolder>${escapeXml(a)}</HostFolder><SandboxFolder>C:\\OMA-Input</SandboxFolder><ReadOnly>true</ReadOnly></MappedFolder>\n<MappedFolder><HostFolder>${escapeXml(b)}</HostFolder><SandboxFolder>C:\\OMA-Output</SandboxFolder><ReadOnly>false</ReadOnly></MappedFolder>\n</MappedFolders>\n<LogonCommand><Command>powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File C:\\OMA-Input\\host-runner.ps1</Command></LogonCommand>\n</Configuration>\n`;
}
function validateSandboxCommand(request) {
  if (!request || !["powershell", "cmd"].includes(request.shell) || typeof request.command !== "string" || !request.command.trim() || request.command.length > 65536 || request.command.includes("\0")) throw new Error("INVALID_COMMAND");
  const cwd = request.cwd ?? ".";
  if (typeof cwd !== "string" || path.win32.isAbsolute(cwd) || cwd.split(/[\\/]/).includes("..") || /[:\x00-\x1f]/.test(cwd)) throw new Error("INVALID_COMMAND_CWD");
  if (!Number.isInteger(request.timeoutMs) || request.timeoutMs < 1 || request.timeoutMs > 90000) throw new Error("INVALID_COMMAND_DEADLINE");
  if (Object.keys(request).some(k => !["shell", "command", "cwd", "timeoutMs"].includes(k))) throw new Error("WORKER_CANNOT_CONFIGURE_HOST");
  return { shell: request.shell, command: request.command, cwd, timeoutMs: request.timeoutMs };
}
function evidenceFingerprint(config) { return crypto.createHash("sha256").update(config).digest("hex"); }
module.exports = { probeWindowsSandbox, buildSandboxConfiguration, validateSandboxCommand, evidenceFingerprint };
