"use strict";

// Failure dimensions are separate from the unchanged per-sample acceptance gate.
function summarizeQualificationRecords(records) {
  const count = predicate => records.filter(predicate).length;
  const code = record => record.result?.error?.code || "";
  const isStatus = (record, name) => record.jobStatus === name || code(record) === `AGY_${name}`;
  return {
    started: records.length,
    completed: count(r => r.jobStatus === "COMPLETED"),
    schemaPass: count(r => r.schemaValid === true),
    semanticPass: count(r => r.semanticPass === true),
    toolFreePass: count(r => r.toolFree?.passed === true),
    semanticFailures: count(r => r.terminalStatus === "SUCCESS" && r.schemaValid === true && r.semanticPass === false),
    schemaFailures: count(r => r.terminalStatus === "SUCCESS" && r.schemaValid === false),
    toolViolations: count(r => r.toolInvocationCount > 0 || code(r) === "TOOL_FREE_POLICY_VIOLATION"),
    authFailures: count(r => isStatus(r, "AUTH_REQUIRED")),
    sessionFailures: count(r => isStatus(r, "SESSION_INVALID")),
    interactiveFailures: count(r => isStatus(r, "INTERACTIVE_INPUT_REQUIRED")),
    permissionFailures: count(r => isStatus(r, "PERMISSION_REQUIRED")),
    environmentFailures: count(r => ["AUTH_REQUIRED", "SESSION_INVALID", "INTERACTIVE_INPUT_REQUIRED", "PERMISSION_REQUIRED"].some(s => isStatus(r, s)) || r.authEvidenceCount > 0),
    providerFailures: count(r => ["AGY_TRANSIENT_NETWORK_ERROR", "ELIGIBILITY_TRANSPORT_EOF", "AGY_PROVIDER_ERROR", "AGY_RATE_LIMITED"].includes(code(r))),
    terminalErrors: count(r => r.terminalStatus && r.terminalStatus !== "SUCCESS"),
    // A provider ERROR does not make a clean natural exit a lifecycle defect.
    lifecycleFailures: count(r => Boolean(r.jobId) && (r.cleanupSuccess === false || (r.lifecycle?.trustedTerminalResult === true && !["NATURAL_EXIT", "HOST_TERMINATED_AFTER_VALID_RESULT"].includes(r.lifecycle.outcome)))),
    untrustedResults: count(r => r.lifecycle?.trustedTerminalResult !== true),
    configDrift: count(r => r.configStable === false),
    silentFailures: count(r => r.jobStatus === "HARD_TIMEOUT" && r.timingMs?.firstStdout === null && r.timingMs?.firstStreamEvent === null),
    hardTimeouts: count(r => r.jobStatus === "HARD_TIMEOUT"),
    cleanupFailures: count(r => r.cleanupSuccess === false),
  };
}

module.exports = { summarizeQualificationRecords };
