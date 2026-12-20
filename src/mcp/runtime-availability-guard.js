"use strict";

// Host admission state, separate from Capability approval and the Worker's auth circuit.
const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { HOST_BRIDGE_DISPATCH } = require('../agents/capability/bridge-dispatch.js');
const { isLocationEligibilityRejection } = require('../agents/integrations/antigravity/runtime-signals.js');
const LOCATION_MESSAGE = 'The provider rejected this account or environment because Antigravity is not available in its location.';
const NATIVE = 'direct-process';
const INVALID_STATE = Object.freeze({ code: 'RUNTIME_AVAILABILITY_STATE_INVALID', message: 'Host runtime availability state could not be read.', revision: null });
function environmentFailure(result) {
  if (result?.status !== 'ERROR' || result.error?.code !== 'AGY_ELIGIBILITY_ERROR') return null;
  if (!isLocationEligibilityRejection(result.error.message)) return null;
  return { code: 'AGY_LOCATION_UNAVAILABLE', message: LOCATION_MESSAGE };
}
function recoverySucceeded(result) {
  const m = result?.metadata;
  return result?.status === 'SUCCESS' && m?.reviewParsed?.valid === true && m.reviewParsed.value?.verdict === 'PASS'
    && m.toolFree?.passed === true && m.settled === true && m.trackedPidResidual === false && m.noResidualProcesses === true
    && ['NATURAL_EXIT', 'HOST_TERMINATED_AFTER_VALID_RESULT'].includes(m.lifecycle?.outcome);
}
function textReceiptSucceeded(result, transport) {
  if (result?.status !== 'SUCCESS' || typeof result.response !== 'string' || !result.response.trim()) return false;
  if (result.exitCode === 0) return true;
  const meta = result.metadata;
  return transport === 'acp' && meta?.lifecycle?.outcome === 'HOST_TERMINATED_AFTER_VALID_RESULT'
    && meta.lifecycle.trustedTerminalResult === true && meta.toolFree?.passed === true
    && meta.settled === true && meta.trackedPidResidual === false && meta.noResidualProcesses === true;
}
class RuntimeAvailabilityGuard {
  constructor({ agentId, adapter, directory }) {
    if (!/^[a-z][a-z0-9_]*$/.test(agentId || '') || !adapter || !path.isAbsolute(directory || '')) throw new TypeError('Host runtime guard configuration required');
    this.agentId = agentId; this.adapter = adapter; this.file = path.join(directory, `${agentId}.json`); this.active = 0;
  }
  get supportsTestContract() { return this.adapter.supportsTestContract === true; }
  get supportsBoundedReview() { return this.adapter.supportsBoundedReview === true; }
  readState(file) {
    let value;
    try { value = JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch (e) { return e.code === 'ENOENT' ? null : INVALID_STATE; }
    if (!value || typeof value !== 'object' || Array.isArray(value) || value.schemaVersion !== 1 || value.agentId !== this.agentId || !['BLOCKED', 'RECOVERED'].includes(value.status)
      || typeof value.revision !== 'string' || value.code !== 'AGY_LOCATION_UNAVAILABLE' || !Number.isFinite(Date.parse(value.observedAt))
      || (value.sourceTransport !== undefined && ![NATIVE, 'acp'].includes(value.sourceTransport))) return INVALID_STATE;
    return value;
  }
  // Existing hosts saved one record. Preserve its identity and original bytes
  // when the other channel changes. Untagged records were native print jobs.
  routeState(transport) {
    const legacy = this.readState(this.file);
    if (legacy === INVALID_STATE || (legacy?.sourceTransport ?? NATIVE) === transport) return { file: this.file, value: legacy };
    if (![NATIVE, 'acp'].includes(transport)) return { file: null, value: null };
    const file = path.join(path.dirname(this.file), `${this.agentId}.${transport}.json`);
    const value = this.readState(file);
    return { file, value: value && value.sourceTransport !== transport ? INVALID_STATE : value };
  }
  recoveryFile(transport, revision) {
    const key = createHash('sha256').update(revision).digest('hex');
    return path.join(path.dirname(this.file), 'recoveries', `${this.agentId}.${transport}.${key}.json`);
  }
  state(transport = this.adapter.transport ?? NATIVE) {
    let { value } = this.routeState(transport);
    // A receipt releases exactly one observed denial. A slower Host can never
    // remove a newer denial, even when the Hosts commit at the same instant.
    while (value?.status === 'BLOCKED') {
      const recovered = this.readState(this.recoveryFile(transport, value.revision));
      if (!recovered) return value;
      if (recovered.status !== 'RECOVERED' || recovered.revision !== value.revision
        || recovered.sourceTransport !== transport || !Number.isFinite(Date.parse(recovered.recoveredAt))) return INVALID_STATE;
      const latest = this.routeState(transport).value;
      if (latest?.status === 'BLOCKED' && latest.revision === value.revision) return recovered;
      value = latest;
    }
    return value;
  }
  block(transport = this.adapter.transport ?? NATIVE) {
    const value = this.state(transport);
    if (value === INVALID_STATE) return value;
    return value?.status === 'BLOCKED' ? { ...value, message: LOCATION_MESSAGE } : null;
  }
  persist(value, transport) {
    const target = this.routeState(transport);
    if (!target.file || target.value === INVALID_STATE) throw Object.assign(new Error(INVALID_STATE.message), { code: INVALID_STATE.code });
    const file = value.status === 'RECOVERED' ? this.recoveryFile(transport, value.revision) : target.file;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temporary = `${file}.${randomUUID()}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify({ ...value, sourceTransport: transport }, null, 2), { flag: 'wx' });
    try { fs.renameSync(temporary, file); }
    finally { fs.rmSync(temporary, { force: true }); }
  }
  transportForTask(task, context) {
    return this.adapter.transportForTask?.(task, context) ?? this.adapter.transport ?? 'direct-process';
  }
  recordOutcome(result, sourceTransport = this.adapter.transport ?? 'direct-process') {
    const failure = environmentFailure(result);
    if (!failure) return false;
    this.persist({ schemaVersion: 1, agentId: this.agentId, status: 'BLOCKED', code: failure.code, revision: randomUUID(), observedAt: new Date().toISOString(), sourceCode: result.error.code }, sourceTransport);
    return true;
  }
  getRuntimeHealth(transport) {
    if (transport === undefined && this.adapter.textTransport === 'acp') {
      const primary = this.getRuntimeHealth(NATIVE);
      if (!['UNAVAILABLE', 'AUTH_BLOCKED'].includes(primary?.status)) return primary;
      const text = this.getRuntimeHealth('acp');
      return text && !['UNAVAILABLE', 'AUTH_BLOCKED'].includes(text.status) ? text : primary;
    }
    transport ??= this.adapter.transport ?? NATIVE;
    const original = this.adapter.getRuntimeHealth?.(transport) || null, block = this.block(transport);
    if (!block) return original;
    return { ...original, status: 'UNAVAILABLE', circuit: original?.circuit || 'CLOSED', activeCount: original?.activeCount || 0,
      lastTransitionAt: block.observedAt || null, lastFailure: { code: block.code, at: block.observedAt || null } };
  }
  unavailable(block, transport) {
    const runtimeHealth = this.getRuntimeHealth(transport);
    return { status: 'ERROR', error: { code: 'AGENT_RUNTIME_UNAVAILABLE', reason: block.code, message: block.message },
      details: { code: 'AGENT_RUNTIME_UNAVAILABLE', reason: block.code, runtimeHealth },
      metadata: { reason: block.code, runtimeHealth, ...(transport ? { transport, attemptsCount: 0 } : {}) } };
  }
  async healthCheck() {
    if (this.adapter.textTransport) {
      const blockedTransports = { [NATIVE]: this.block(NATIVE), acp: this.block('acp') };
      return this.adapter.healthCheck({ blockedTransports });
    }
    const block = this.block();
    if (block) return this.unavailable(block);
    return this.adapter.healthCheck?.() ?? { status: 'SUCCESS' };
  }
  async runTask(task, context = {}) {
    const transport = this.transportForTask(task, context);
    const block = this.block(transport);
    // A new real order may reach the same official endpoint after a previous
    // location denial. Never retry the same order or change its provider.
    const freshOrder = context[HOST_BRIDGE_DISPATCH] && !this.active && block?.code === 'AGY_LOCATION_UNAVAILABLE';
    if (block && !freshOrder) return this.unavailable(block, transport);
    this.active++;
    try {
      const result = await (this.adapter.runTask || this.adapter.run).call(this.adapter, task, context);
      if (this.recordOutcome(result, transport)) return { ...result, error: { ...result.error, reason: 'AGY_LOCATION_UNAVAILABLE' } };
      if (freshOrder && this.block(transport)?.revision === block.revision && (recoverySucceeded(result) || textReceiptSucceeded(result, transport))) {
        this.persist({ ...block, status: 'RECOVERED', recoveredAt: new Date().toISOString(), recovery: 'WORKER_TASK_RECEIPT' }, transport);
      }
      return result;
    }
    finally { this.active--; }
  }
  run(task, context) { return this.runTask(task, context); }
  cancel(id) { return typeof this.adapter.cancel === 'function' ? this.adapter.cancel(id) : false; }
  // Only Host diagnostics call recovery; no Worker tool or MCP endpoint exposes it.
  async probeRecovery(task, context = {}) {
    if (this.active || this.adapter.getRuntimeHealth?.()?.activeCount > 0 || task?.executionProfile !== 'reviewer_safe' || !task.metadata?.reviewPackage)
      throw Object.assign(new Error('Bounded, idle Host review required for recovery'), { code: 'RUNTIME_RECOVERY_REJECTED' });
    const transport = this.transportForTask(task, context);
    const originalBlock = this.block(transport);
    if (originalBlock?.code === INVALID_STATE.code) return this.unavailable(originalBlock, transport);
    this.active++;
    try {
      const result = await (this.adapter.runTask || this.adapter.run).call(this.adapter, task, context);
      if (this.recordOutcome(result, transport)) return result;
      if (recoverySucceeded(result) && originalBlock && this.block(transport)?.revision === originalBlock.revision)
        this.persist({ ...originalBlock, status: 'RECOVERED', recoveredAt: new Date().toISOString(), recovery: 'BOUNDED_REVIEW_SCHEMA_TOOL_FREE_LIFECYCLE_PASS' }, transport);
      return result;
    } finally { this.active--; }
  }
}
function attachAvailabilityGuards(runtimeRegistry, directory) {
  for (const entry of runtimeRegistry.entries.values()) if (!(entry.adapter instanceof RuntimeAvailabilityGuard))
    entry.adapter = new RuntimeAvailabilityGuard({ agentId: entry.agentId, adapter: entry.adapter, directory });
  return runtimeRegistry;
}
module.exports = { RuntimeAvailabilityGuard, attachAvailabilityGuards, environmentFailure, recoverySucceeded };
