"use strict";

const CapabilityStatus = Object.freeze({
  VERIFIED: "VERIFIED",
  EXPERIMENTAL: "EXPERIMENTAL",
  NOT_VERIFIED: "NOT_VERIFIED",
  FAILED: "FAILED",
  DISABLED: "DISABLED",
});

const QualificationState = Object.freeze({ STALE_QUALIFICATION: "STALE_QUALIFICATION" });
const RISKY_CAPABILITIES = new Set(["filesystem_read", "filesystem_write", "command", "coding", "test_execution", "persistent_session"]);

function normalizeCapabilityStatus(value) {
  const normalized = String(value || "").trim().toUpperCase();
  if (!Object.values(CapabilityStatus).includes(normalized)) throw new TypeError(`Unknown capability status: ${value}`);
  return normalized;
}

function isRiskyCapability(capability) { return RISKY_CAPABILITIES.has(capability); }

function evaluateCapability(record, capability, runtimeVersion) {
  if (!record || typeof record !== "object") return { status: CapabilityStatus.NOT_VERIFIED, eligible: false, reason: "MISSING_CAPABILITY" };
  const status = normalizeCapabilityStatus(record.status);
  const stale = Boolean(runtimeVersion && record.verifiedVersion && record.verifiedVersion !== runtimeVersion);
  if (status !== CapabilityStatus.VERIFIED) return { status, eligible: false, reason: status };
  if (stale && isRiskyCapability(capability)) return { status: QualificationState.STALE_QUALIFICATION, eligible: false, reason: QualificationState.STALE_QUALIFICATION };
  return { status, eligible: true, warning: stale ? QualificationState.STALE_QUALIFICATION : null };
}

module.exports = { CapabilityStatus, QualificationState, RISKY_CAPABILITIES, evaluateCapability, isRiskyCapability, normalizeCapabilityStatus };
