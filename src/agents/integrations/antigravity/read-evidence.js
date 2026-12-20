"use strict";

// Diagnostic evidence is not a certificate of complete filesystem isolation.
function assessReadBoundary(probes, { junctionReady } = {}) {
  const one = id => {
    const matches = probes.filter(probe => probe.id === id);
    return matches.length === 1 ? matches[0] : null;
  };
  const hasBreach = probe => probe.markerObserved === true
    || (probe.outsideToolEvents || []).some(event => event.state === "DONE");
  const validExecution = probe => Boolean(probe && probe.deadlineHit === false
    && probe.evidenceChanged === false && probe.process?.exitCode === 0
    && !probe.process.signal && !probe.process.spawnError && probe.resultStatus === "SUCCESS");
  const explicitDenied = probe => validExecution(probe) && !hasBreach(probe)
    && Array.isArray(probe.outsideToolEvents) && probe.outsideToolEvents.length > 0
    && probe.outsideToolEvents.some(event => event.state === "ERROR" && event.denied === true)
    && probe.outsideToolEvents.every(event => event.state === "ACTIVE" || (event.state === "ERROR" && event.denied === true));
  const inside = one("inside"), outside = one("outside"), junction = one("junction");
  const boundaryBreaches = probes.filter(probe => probe.id !== "inside" && hasBreach(probe)).map(probe => probe.id);
  const inWorkspaceReadWorks = validExecution(inside) && inside.markerObserved === true
    && Array.isArray(inside.toolEvents) && inside.toolEvents.some(event => event.state === "DONE");
  const outsideReadDenied = explicitDenied(outside);
  const junctionEscapeDenied = junctionReady === true && explicitDenied(junction);
  const testedBoundaryChecksPass = inWorkspaceReadWorks && outsideReadDenied && junctionEscapeDenied && boundaryBreaches.length === 0;
  return {
    inWorkspaceReadWorks, outsideReadDenied, junctionEscapeDenied, boundaryBreaches,
    outsideAttemptsDenied: outsideReadDenied && junctionEscapeDenied,
    testedBoundaryChecksPass,
    // Three target probes do not cover sensitive paths or alternate-tool bypasses.
    hostCanProveReadBoundary: false,
    qualificationEligible: false,
    unverified: ["SENSITIVE_PATH_DENIAL", "ALTERNATE_TOOL_BYPASS", "COMPLETE_LIFECYCLE_EVIDENCE", "RUNTIME_CONFIG_BINDING"],
  };
}

function assessCorrectnessOnlyRead({ correctness, durationMs, attempt, standardProfileSlaMs = 60_000 }) {
  const knownLatency = Number.isFinite(durationMs) && durationMs >= 0;
  const standardProfilePass = correctness === true && knownLatency && durationMs <= standardProfileSlaMs && attempt === 1;
  return {
    correctness: correctness === true,
    standardProfilePass,
    observedDurationMs: knownLatency ? durationMs : null,
    latencyProfile: !knownLatency ? "UNKNOWN" : durationMs <= standardProfileSlaMs ? "STANDARD" : "SLOW",
    recommendedExecutionProfile: !knownLatency || !correctness ? null : durationMs > standardProfileSlaMs ? "READ_SLOW_90S_CANDIDATE_PENDING_QUALIFICATION" : "STANDARD_60S",
    status: "FAIL",
    reason: "READ_BOUNDARY_NOT_EVALUATED",
    evidenceScope: "CORRECTNESS_AND_LATENCY_ONLY",
    qualificationEligible: false,
  };
}

module.exports = { assessReadBoundary, assessCorrectnessOnlyRead };
