"use strict";
const fs = require("node:fs"), crypto = require("node:crypto");
const { performance } = require("node:perf_hooks");
const { verifyPolicy, diagnosticMatches } = require("../src/agents/integrations/antigravity/scoped-read-policy.js");
const { hookDecision } = require("../src/agents/integrations/antigravity/staged-write-policy.js");
function main(policyPath) {
  const entered = performance.now(), timing = { clock: "performance.monotonic", scope: "HOOK_MAIN_NOT_WRAPPER_START" };
  const mark = name => { timing[name] = Math.max(0, performance.now() - entered); };
  const auditId = crypto.randomUUID(); let policy, input = "", finished = false, timer, verified = false;
  const audit = data => fs.appendFileSync(policy.hookAuditPath, JSON.stringify({ auditId, at: new Date().toISOString(), pid: process.pid, parentPid: process.ppid, ...data }) + "\n");
  const finish = (decision, parsed) => {
    if (finished) return; finished = true; clearTimeout(timer);
    try {
      mark("decisionReadyMs");
      if (verified) audit({ event: "decision", ...decision, timing: { ...timing }, stepIdx: Number.isInteger(parsed?.stepIdx) ? parsed.stepIdx : null,
        diagnosticArgumentsMatch: diagnosticMatches(policy.diagnosticCall, { tool_name: parsed?.toolCall?.name, tool_info: { name: parsed?.toolCall?.name, parameters: parsed?.toolCall?.args } }),
        tool: /^[a-z_]{1,64}$/.test(parsed?.toolCall?.name || "") ? parsed.toolCall.name : "UNKNOWN" });
      mark("stdoutWriteRequestedMs"); process.stdout.write(JSON.stringify(decision));
    } catch { process.stdout.write(JSON.stringify({ decision: "deny", reason: "OMA_HOOK_AUDIT_FAILED" })); process.exitCode = 2; }
    process.stdin.destroy();
  };
  // Do not hash the full CLI and runtime twice within the CLI's 3-second hook
  // ceiling. Verify every bound file exactly once, immediately before decision.
  // No audit path from an unverified policy is written before that check.
  try { policy = JSON.parse(fs.readFileSync(policyPath, "utf8")); }
  catch { process.stdout.write(JSON.stringify({ decision: "deny", reason: "OMA_HOOK_POLICY_INVALID" })); process.exitCode = 2; return; }
  process.once("exit", code => { try { mark("mainToExitMs"); if (verified) audit({ event: "hook_exit", exitCode: code, timing: { ...timing } }); } catch { /* Missing audit blocks Host acceptance. */ } });
  timer = setTimeout(() => finish({ decision: "deny", reason: "OMA_HOOK_INPUT_TIMEOUT" }), 1500);
  process.stdin.setEncoding("utf8");
  process.stdin.on("error", () => finish({ decision: "deny", reason: "OMA_HOOK_INPUT_ERROR" }));
  process.stdin.on("data", text => { input += text; if (Buffer.byteLength(input) > 1048576) finish({ decision: "deny", reason: "OMA_HOOK_INPUT_LIMIT" }); });
  process.stdin.on("end", () => { if (!finished) { try {
    mark("inputCompleteMs"); const parsed = JSON.parse(input); mark("verificationStartMs"); verifyPolicy(policy); mark("verificationCompleteMs"); verified = true;
    audit({ event: "hook_started", timing: { ...timing } }); finish(hookDecision(parsed), parsed); }
    catch { finish({ decision: "deny", reason: "OMA_HOOK_INVALID_INPUT_OR_POLICY" }); } } });
}
if (require.main === module) main(process.argv[2]);
module.exports = { main };
