"use strict";

const fs = require("node:fs");
const path = require("node:path");

const RuntimeHealthStatus = Object.freeze({ READY: "READY", ACTIVE: "ACTIVE", DEGRADED: "DEGRADED", AUTH_BLOCKED: "AUTH_BLOCKED", UNAVAILABLE: "UNAVAILABLE" });
const CircuitState = Object.freeze({ CLOSED: "CLOSED", OPEN_AUTH: "OPEN_AUTH", HALF_OPEN: "HALF_OPEN" });
const AUTH_FAILURE_CODES = new Set(["AGY_AUTH_REQUIRED", "AGY_SESSION_INVALID", "AGY_INTERACTIVE_INPUT_REQUIRED"]);

function clone(value) { return JSON.parse(JSON.stringify(value)); }

class AgyRuntimeHealth {
  constructor({ stateFile = null } = {}) {
    this.stateFile = stateFile ? path.resolve(stateFile) : null;
    this.status = RuntimeHealthStatus.READY;
    this.circuit = CircuitState.CLOSED;
    this.activeCount = 0;
    this.lastTransitionAt = new Date().toISOString();
    this.lastFailure = null;
    if (this.stateFile && fs.existsSync(this.stateFile)) {
      const saved = JSON.parse(fs.readFileSync(this.stateFile, "utf8"));
      if (saved.status === RuntimeHealthStatus.AUTH_BLOCKED && saved.circuit === CircuitState.OPEN_AUTH) {
        this.status = RuntimeHealthStatus.AUTH_BLOCKED;
        this.circuit = CircuitState.OPEN_AUTH;
        this.lastFailure = saved.lastFailure || null;
        this.lastTransitionAt = saved.lastTransitionAt || this.lastTransitionAt;
      }
    }
  }

  #persistCircuit() {
    if (!this.stateFile) return;
    fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
    const temporary = `${this.stateFile}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, `${JSON.stringify(this.snapshot(), null, 2)}\n`, "utf8");
    fs.renameSync(temporary, this.stateFile);
  }

  snapshot() { return clone({ status: this.status, circuit: this.circuit, activeCount: this.activeCount, lastTransitionAt: this.lastTransitionAt, lastFailure: this.lastFailure }); }
  canDispatch() { return this.status !== RuntimeHealthStatus.AUTH_BLOCKED && this.status !== RuntimeHealthStatus.UNAVAILABLE && this.circuit !== CircuitState.OPEN_AUTH; }

  markActive() {
    if (!this.canDispatch()) return false;
    this.activeCount += 1; this.status = RuntimeHealthStatus.ACTIVE; this.lastTransitionAt = new Date().toISOString();
    return true;
  }

  markSuccess() {
    this.activeCount = Math.max(0, this.activeCount - 1);
    if (this.circuit === CircuitState.OPEN_AUTH) return;
    if (this.activeCount === 0) this.status = RuntimeHealthStatus.READY;
    this.lastTransitionAt = new Date().toISOString();
  }

  markDegraded(error) {
    this.activeCount = Math.max(0, this.activeCount - 1);
    if (this.circuit === CircuitState.OPEN_AUTH) return;
    this.status = this.activeCount ? RuntimeHealthStatus.ACTIVE : RuntimeHealthStatus.DEGRADED;
    this.lastFailure = error ? { code: error.code || "AGY_RUNTIME_ERROR", at: new Date().toISOString() } : this.lastFailure;
    this.lastTransitionAt = new Date().toISOString();
  }

  markAuthBlocked(error) {
    this.activeCount = Math.max(0, this.activeCount - 1);
    this.status = RuntimeHealthStatus.AUTH_BLOCKED; this.circuit = CircuitState.OPEN_AUTH;
    this.lastFailure = { code: error?.code || "AGY_AUTH_REQUIRED", at: new Date().toISOString() };
    this.lastTransitionAt = new Date().toISOString();
    this.#persistCircuit();
  }

  markUnavailable(error) {
    this.status = RuntimeHealthStatus.UNAVAILABLE; this.lastFailure = { code: error?.code || "AGY_RUNTIME_UNAVAILABLE", at: new Date().toISOString() }; this.lastTransitionAt = new Date().toISOString();
  }

  beginRecovery() {
    if (this.circuit !== CircuitState.OPEN_AUTH) return false;
    this.circuit = CircuitState.HALF_OPEN; this.status = RuntimeHealthStatus.ACTIVE; this.activeCount = 1; this.lastTransitionAt = new Date().toISOString();
    return true;
  }

  completeRecovery(success, error = null) {
    this.activeCount = 0;
    if (success) { this.circuit = CircuitState.CLOSED; this.status = RuntimeHealthStatus.READY; this.lastFailure = null; }
    else { this.circuit = CircuitState.OPEN_AUTH; this.status = RuntimeHealthStatus.AUTH_BLOCKED; this.lastFailure = { code: error?.code || "AGY_AUTH_REQUIRED", at: new Date().toISOString() }; }
    this.lastTransitionAt = new Date().toISOString();
    this.#persistCircuit();
  }
}

function isAgyAuthFailure(error) { return AUTH_FAILURE_CODES.has(error?.code); }

module.exports = { AgyRuntimeHealth, AUTH_FAILURE_CODES, CircuitState, RuntimeHealthStatus, isAgyAuthFailure };
