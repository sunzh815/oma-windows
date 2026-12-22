"use strict";

/**
 * Host-level execution timeout configuration for OMA runtime entries.
 *
 * The execution timeout is a Runtime parameter, not an agent-identity policy:
 * every adapter receives the same resolved value through
 * `payload.timeoutMs`, and nothing here inspects an agent id.
 *
 * Resolution is env-only so that a launcher can grant a wider execution
 * window without editing source or the registry:
 *
 *   configured     -> the configured value
 *   not configured -> DEFAULT_EXECUTION_TIMEOUT_MS
 *
 * An invalid value fails fast instead of silently falling back, so a typo can
 * never masquerade as the default budget.
 */

const EXECUTION_TIMEOUT_ENV = "OMA_EXECUTION_TIMEOUT_MS";
const DEFAULT_EXECUTION_TIMEOUT_MS = 90_000;
const MIN_EXECUTION_TIMEOUT_MS = 1_000;
const MAX_EXECUTION_TIMEOUT_MS = 300_000;

/**
 * Resolve the execution timeout in milliseconds from an environment object.
 * @param env - environment mapping; defaults to `process.env`.
 * @returns the configured value, or the 90000 ms default when unset/empty.
 * @throws TypeError when the value is not an integer number of milliseconds.
 * @throws RangeError when the value falls outside the supported range.
 */
function resolveExecutionTimeoutMs(env = process.env) {
  const raw = env?.[EXECUTION_TIMEOUT_ENV];
  if (raw === undefined || raw === null || (typeof raw === "string" && raw.trim() === "")) return DEFAULT_EXECUTION_TIMEOUT_MS;
  const value = Number(raw);
  if (!Number.isInteger(value)) {
    throw new TypeError(`${EXECUTION_TIMEOUT_ENV} must be an integer number of milliseconds, received ${JSON.stringify(raw)}`);
  }
  if (value < MIN_EXECUTION_TIMEOUT_MS || value > MAX_EXECUTION_TIMEOUT_MS) {
    throw new RangeError(`${EXECUTION_TIMEOUT_ENV} must be between ${MIN_EXECUTION_TIMEOUT_MS} and ${MAX_EXECUTION_TIMEOUT_MS} ms, received ${value}`);
  }
  return value;
}

module.exports = {
  DEFAULT_EXECUTION_TIMEOUT_MS,
  EXECUTION_TIMEOUT_ENV,
  MAX_EXECUTION_TIMEOUT_MS,
  MIN_EXECUTION_TIMEOUT_MS,
  resolveExecutionTimeoutMs,
};
