"use strict";
const crypto = require('node:crypto');
const { relativePath } = require('./scoped-file-broker');
const { validateSandboxCommand } = require('./windows-sandbox');
const digest = value => crypto.createHash('sha256').update(value).digest('hex');
const error = code => Object.assign(new Error(code), { code });
const failed = (status, code) => ({ status, error: { code }, stdout: '', stderr: '', exitCode: null });
const safeId = id => typeof id === 'string' && /^[A-Za-z0-9_.-]{1,128}$/.test(id);
const requiredProof = ['disabledNetwork', 'guestProcessExit', 'processTree', 'scopedInstanceStop', 'verifiedInstanceRemoval'];

// Workspace input consists solely of bounded Host snapshots, including staged edits if
// authorized. Never pass a host path, host environment, or live project mapping to a guest.
function prepareGuestCommand(request, context, now = Date.now()) {
  const command = validateSandboxCommand(request);
  const cwd = relativePath(command.cwd, true);
  if (!safeId(context?.taskId) || !safeId(context.workspace?.id) || !Number.isSafeInteger(context.deadlineAtMs))
    throw error('INVALID_HOST_COMMAND_SCOPE');
  const deadlineAtMs = Math.min(context.deadlineAtMs, now + command.timeoutMs);
  if (deadlineAtMs <= now) throw error('COMMAND_DEADLINE_EXPIRED');
  const source = context.workspace.files;
  if (!Array.isArray(source) || source.length > 128) throw error('INVALID_HOST_WORKSPACE_SNAPSHOT');
  const files = [], names = new Set();
  let bytes = 0;
  for (const file of source) {
    const name = relativePath(file?.path);
    if (typeof file?.text !== 'string' || Buffer.byteLength(file.text) > 1048576 || file.sha256 !== digest(file.text)
      || names.has(name.toLowerCase())) throw error('INVALID_HOST_WORKSPACE_SNAPSHOT');
    names.add(name.toLowerCase());
    bytes += Buffer.byteLength(file.text);
    if (bytes > 4 * 1048576) throw error('HOST_WORKSPACE_SNAPSHOT_TOO_LARGE');
    files.push(Object.freeze({ path: name, text: file.text, sha256: file.sha256 }));
  }
  for (const name of names) {
    const parts = name.split('/');
    while (parts.length > 1) {
      parts.pop();
      if (names.has(parts.join('/'))) throw error('INVALID_HOST_WORKSPACE_SNAPSHOT');
    }
  }
  if (cwd !== '.' && !files.some(f => f.path.startsWith(cwd + '/'))) throw error('COMMAND_CWD_NOT_IN_SNAPSHOT');
  return Object.freeze({ taskId: context.taskId, workspaceId: context.workspace.id, files: Object.freeze(files),
    shell: command.shell, command: command.command, commandSha256: digest(command.command), cwd, deadlineAtMs });
}

function qualified(backend) {
  if (!backend || typeof backend.reserve !== 'function' || !backend.approval || !backend.binding) return false;
  const a = backend.approval;
  return a.scope === 'WINDOWS_SANDBOX_TERMINAL' && a.qualification === 'PASS' && a.approved === true
    && typeof a.evidenceId === 'string' && a.evidenceId.length > 0
    && /^[a-f0-9]{64}$/.test(a.bindingSha256) && a.bindingSha256 === backend.binding.sha256
    && requiredProof.every(key => a.proofs?.[key] === true);
}

function bounded(promise, ms, onTimeout) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(error(onTimeout)), Math.max(1, ms));
  })]).finally(() => clearTimeout(timer));
}

// The resolver is Host code. ACP callers can supply only validateSandboxCommand's four fields.
// There is currently no production supervisor with verified per-instance stop on this Host.
// A one-off read-only HCS observation does not qualify a general terminal supervisor.
function createSandboxCommandCandidate({ resolveQualifiedSupervisor = () => null } = {}) {
  return async function runSandboxCommand(request, context = {}) {
    let spec;
    try { spec = prepareGuestCommand(request, context); }
    catch (e) { return failed(e.code === 'COMMAND_DEADLINE_EXPIRED' ? 'TIMEOUT' : 'ERROR', e.code || e.message); }
    if (context.signal?.aborted) return failed('CANCELLED', 'CANCELLED');
    let backend;
    try { backend = resolveQualifiedSupervisor(); }
    catch { return failed('ENVIRONMENT_NOT_READY', 'SANDBOX_INSTANCE_SUPERVISOR_UNAVAILABLE'); }
    if (!qualified(backend)) return failed('ENVIRONMENT_NOT_READY', 'SANDBOX_INSTANCE_SUPERVISOR_NOT_QUALIFIED');
    // reserve is synchronous, cannot launch, and returns the unique task lease before start.
    // Cleanup must remain possible even when launch() stalls or the guest exits abnormally.
    let lease;
    try { lease = backend.reserve(spec.taskId); } catch { return failed('ENVIRONMENT_NOT_READY', 'SANDBOX_LEASE_UNAVAILABLE'); }
    if (!lease || !safeId(lease.id) || lease.taskId !== spec.taskId || typeof lease.launch !== 'function' || typeof lease.stopAndVerify !== 'function')
      return failed('ENVIRONMENT_NOT_READY', 'SANDBOX_LEASE_INVALID');
    const abort = new AbortController();
    let cancel, receipt, outcome;
    const cancelled = new Promise((_, reject) => {
      cancel = () => { abort.abort(); reject(error('CANCELLED')); };
    });
    context.signal?.addEventListener('abort', cancel, { once: true });
    try {
      const remaining = spec.deadlineAtMs - Date.now();
      if (context.signal?.aborted) throw error('CANCELLED');
      if (remaining <= 0) throw error('COMMAND_DEADLINE_EXPIRED');
      receipt = await bounded(Promise.race([cancelled, lease.launch(spec, abort.signal)]), remaining, 'COMMAND_DEADLINE_EXPIRED');
      if (Date.now() >= spec.deadlineAtMs) throw error('COMMAND_DEADLINE_EXPIRED');
      const valid = receipt?.source === 'HOST_OBSERVED_GUEST_PROCESS' && receipt.leaseId === lease.id && receipt.taskId === spec.taskId
        && receipt.commandSha256 === spec.commandSha256 && Number.isInteger(receipt.exitCode)
        && [receipt.stdout, receipt.stderr].every(text => typeof text === 'string' && Buffer.byteLength(text) <= 262144);
      if (!valid) throw error('GUEST_EXIT_RECEIPT_UNVERIFIED');
      outcome = { status: 'COMPLETED', exitCode: receipt.exitCode, stdout: receipt.stdout, stderr: receipt.stderr };
    } catch (e) {
      const code = e.code || 'SANDBOX_GUEST_EXECUTION_FAILED';
      outcome = failed(code === 'CANCELLED' ? 'CANCELLED' : code === 'COMMAND_DEADLINE_EXPIRED' ? 'TIMEOUT' : 'ERROR', code);
    } finally {
      context.signal?.removeEventListener('abort', cancel);
      abort.abort();
      try {
        // Separate lifecycle-only grace. No command is allowed to continue under this grace.
        const cleanup = await bounded(Promise.resolve(lease.stopAndVerify()), 5000, 'SANDBOX_CLEANUP_DEADLINE');
        if (cleanup?.leaseId !== lease.id || cleanup.taskId !== spec.taskId || cleanup.systemRemoved !== true
          || cleanup.processTreeClean !== true || cleanup.source !== 'HOST_VERIFIED_INSTANCE') throw error('SANDBOX_CLEANUP_UNVERIFIED');
        outcome.cleanup = { verified: true, leaseId: lease.id };
      } catch {
        outcome = { ...failed('CLEANUP_FAILED', 'SANDBOX_CLEANUP_UNVERIFIED'), executionStatus: outcome.status };
      }
    }
    return outcome;
  };
}

module.exports = { createSandboxCommandCandidate, prepareGuestCommand, qualifiedSandboxSupervisor: qualified };
