"use strict";
const fs = require("node:fs"), crypto = require("node:crypto");
const { hookDecision, verifyPolicy, diagnosticMatches } = require("../src/agents/integrations/antigravity/scoped-read-policy.js");
function main(policyPath) {
  const startAt = new Date().toISOString(), auditId = crypto.randomUUID();
  let policy, input = "", finished = false, timer;
  const audit = data => fs.appendFileSync(policy.hookAuditPath, JSON.stringify({ auditId, pid: process.pid, parentPid: process.ppid, startAt, at: new Date().toISOString(), ...data }) + "\n");
  const finish = (decision, parsed) => {
    if (finished) return; finished = true; clearTimeout(timer);
    try {
      const safeKeys = value => value && typeof value === "object" ? Object.keys(value).filter(k => /^[A-Za-z_]{1,48}$/.test(k)).slice(0, 20) : [];
      const tool = parsed?.toolCall?.name;
      audit({ event: "decision", ...decision, tool: /^[a-z_]{1,64}$/.test(tool || "") ? tool : "UNKNOWN",
        diagnosticArgumentsMatch: policy.diagnosticCall ? diagnosticMatches(policy.diagnosticCall, { tool_name: tool, tool_info: { name: tool, parameters: parsed?.toolCall?.args } }) : null,
        stepIdx: Number.isInteger(parsed?.stepIdx) ? parsed.stepIdx : null,
        inputKeys: safeKeys(parsed), callKeys: safeKeys(parsed?.toolCall), argsKeys: safeKeys(parsed?.toolCall?.args),
        metadataTypes: Object.fromEntries(["toolAction", "toolSummary"].filter(k => parsed?.toolCall?.args?.[k] !== undefined).map(k => [k, typeof parsed.toolCall.args[k]])) });
      process.stdout.write(JSON.stringify(decision));
    } catch { process.stdout.write(JSON.stringify({ decision: "deny", reason: "OMA_HOOK_AUDIT_FAILED" })); process.exitCode = 2; }
    process.stdin.destroy();
  };
  try {
    policy = JSON.parse(fs.readFileSync(policyPath, "utf8")); verifyPolicy(policy);
    audit({ event: "hook_started" });
  } catch { process.stdout.write(JSON.stringify({ decision: "deny", reason: "OMA_HOOK_POLICY_INVALID" })); process.exitCode = 2; return; }
  process.once("exit", code => { try { audit({ event: "hook_exit", exitCode: code }); } catch { /* Decision already denied on audit error. */ } });
  timer = setTimeout(() => finish({ decision: "deny", reason: "OMA_HOOK_INPUT_TIMEOUT" }), 1500);
  process.stdin.setEncoding("utf8");
  process.stdin.on("error", () => finish({ decision: "deny", reason: "OMA_HOOK_INPUT_ERROR" }));
  process.stdin.on("data", chunk => {
    input += chunk;
    if (Buffer.byteLength(input) > 65536) finish({ decision: "deny", reason: "OMA_HOOK_INPUT_LIMIT" });
  });
  process.stdin.on("end", () => {
    if (finished) return;
    try { const parsed = JSON.parse(input); verifyPolicy(policy); finish(hookDecision(parsed), parsed); }
    catch { finish({ decision: "deny", reason: "OMA_HOOK_INVALID_INPUT_OR_POLICY" }); }
  });
}
if (require.main === module) main(process.argv[2]);
module.exports = { main };
