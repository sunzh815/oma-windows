"use strict";
const {createHash} = require('node:crypto');
const isTag = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);

// A compute-system ID is a logical identifier. The VM running under it has a
// separate RuntimeId. Either field may outlive the other during shutdown.
function validSample(sample, i, samples) {
  if (sample?.available !== true || sample.index !== i || sample.identitySchema !== 'hcs-vm-row-v1'
      || !Array.isArray(sample.instances) || !Number.isFinite(Date.parse(sample.utc))) return false;
  if (i) {
    const elapsed = Date.parse(sample.utc) - Date.parse(samples[i - 1].utc);
    if (elapsed <= 0 || elapsed > 6500) return false;
  }
  const systems = new Set();
  for (const vm of sample.instances) {
    if (!isTag(vm?.systemTag) || (vm.runtimeTag !== null && !isTag(vm.runtimeTag)) || systems.has(vm.systemTag)) return false;
    systems.add(vm.systemTag);
  }
  return true;
}

function verifyGuestObservation(guest, receipt, samples, expectedChallenge, hostPeer, expectedSession) {
  guest = guest || {};
  receipt = receipt || {};
  samples = Array.isArray(samples) ? samples : [];
  const driverStarted = Date.parse(guest.startUtc), started = Date.parse(guest.launchUtc), finished = Date.parse(guest.finishedUtc);
  const validChallenge = typeof expectedChallenge === 'string' && /^[0-9a-f]{32}$/.test(expectedChallenge);
  const reportedRuntime = receipt.identityTags?.guestVirtualMachineId;
  // Host socket metadata is a separate input. A guest cannot self-issue a peer receipt.
  const peerRequested = guest.identityProbeRequested === true || hostPeer != null;
  const received = Date.parse(hostPeer?.receivedUtc);
  const boundPeer = peerRequested && hostPeer?.source === 'HYPERV_ACCEPTED_PEER' && hostPeer.status === 'MATCH'
    && isTag(hostPeer.runtimeTag) && validChallenge && /^[0-9a-f]{32}$/.test(expectedSession || '')
    && hostPeer.session === expectedSession && received >= started && received <= finished
    && hostPeer.challengeSha256 === createHash('sha256').update(expectedChallenge, 'ascii').digest('hex');
  const guestRuntime = peerRequested ? (boundPeer ? hostPeer.runtimeTag : null) : reportedRuntime;
  const firmware = receipt.identityTags?.smbiosUuid;
  const client = guest.clientIdentity || {};
  const rows = s => Array.isArray(s?.instances) ? s.instances.filter(vm => vm && typeof vm === 'object') : [];
  const active = samples.filter(s => Date.parse(s?.utc) >= started && Date.parse(s?.utc) <= finished);
  const before = samples.filter(s => Date.parse(s?.utc) < started);
  const after = samples.filter(s => Date.parse(s?.utc) > finished);
  const runtimeMatches = vm => isTag(guestRuntime) && vm.runtimeTag === guestRuntime;
  const neighboring = peerRequested ? [active.findLast(s => Date.parse(s.utc) <= received),
    active.find(s => Date.parse(s.utc) >= received)].filter(Boolean) : [];
  const peerSeenInInventory = neighboring.some(s => Math.abs(Date.parse(s.utc) - received) <= 6500 && rows(s).some(runtimeMatches));
  const systems = new Set(active.flatMap(rows).filter(runtimeMatches).map(vm => vm.systemTag));
  const system = systems.size === 1 ? [...systems][0] : null;
  const taskPresent = s => rows(s).some(vm => runtimeMatches(vm) || (isTag(system) && vm.systemTag === system));
  let appeared = false, disappeared = false, reappeared = false;
  for (const sample of samples) {
    if (taskPresent(sample)) {
      if (disappeared) reappeared = true;
      appeared = true;
    } else if (appeared) disappeared = true;
  }
  const checks = {
    hostRun: guest.launched === true && guest.admin === false && guest.hostFallbackAllowed === false
      && !guest.error && Number.isFinite(driverStarted) && driverStarted <= started && started < finished,
    guestReceiptBound: validChallenge && receipt.challenge === expectedChallenge && receipt.value === 91,
    guestExecution: guest.guestConfirmed === true && receipt.distinctMachine === true && receipt.guestAccountRid === 504 && receipt.activeNetworkAdapters === 0,
    shutdownAcknowledged: guest.shutdownRequestAccepted === true && receipt.shutdownRequestAccepted === true && receipt.shutdownExitCode === 0,
    visibleClientCleanup: guest.visibleClientsClean === true && Array.isArray(guest.after) && guest.after.length === 0,
    completeObservation: samples.length >= 5 && samples.every(validSample),
    baselineBeforeLaunch: rows(samples[0]).length === 0 && before.length > 0 && before.every(s => !taskPresent(s)),
    observedGuestWhileRunning: systems.size > 0,
    identityBound: isTag(system) && !reappeared
      && (!peerRequested || (boundPeer && peerSeenInInventory && (reportedRuntime == null || reportedRuntime === guestRuntime)))
      && client.conflict !== true && (client.runtimeTag == null || client.runtimeTag === guestRuntime)
      && (client.systemTag == null || client.systemTag === system)
      && samples.every(s => rows(s).every(vm => (!runtimeMatches(vm) || vm.systemTag === system)
        && (vm.systemTag !== system || vm.runtimeTag == null || runtimeMatches(vm)))),
    verifiedDisappearance: isTag(system) && !reappeared && after.length >= 3 && after.slice(-3).every(s => !taskPresent(s)),
  };
  const status = Object.values(checks).every(Boolean) ? 'GUEST_SMOKE_PASS' : 'GUEST_CLEANUP_UNVERIFIED';
  let reason = null;
  if (status !== 'GUEST_SMOKE_PASS') {
    if (!checks.completeObservation) reason = 'HCS_OBSERVATION_INCOMPLETE';
    else if (peerRequested && !boundPeer) reason = 'HOST_PEER_IDENTITY_UNVERIFIED';
    else if (!isTag(guestRuntime)) reason = 'GUEST_VM_ID_UNAVAILABLE';
    else if (!systems.size) reason = 'GUEST_RUNTIME_NOT_MATCHED';
    else if (!checks.baselineBeforeLaunch || !checks.identityBound) reason = 'TASK_INSTANCE_NOT_UNIQUE';
    else if (!checks.verifiedDisappearance) reason = 'INSTANCE_REMOVAL_UNVERIFIED';
    else reason = 'RUN_EVIDENCE_INVALID';
  }
  // Persist only source availability, counts, and the lifetime of the bound task.
  // Neither the physical firmware identifier nor an untyped historical GUID grants a match.
  const correlation = {
    guestVmIdAvailable: isTag(reportedRuntime), firmwareUuidAvailable: isTag(firmware), hostPeerMatched: boundPeer === true,
    clientRuntimeIdAvailable: isTag(client.runtimeTag), clientSystemIdAvailable: isTag(client.systemTag),
    runningSnapshotCount: active.length, runningSnapshotsWithNewVm: active.filter(s => rows(s).length > 0).length,
  };
  return {status, reason, checks, correlation, matchedSystemCount: systems.size, postCleanupSnapshotCount: after.length,
    observations: samples.map(s => ({ index: s?.index, utc: s?.utc, available: s?.available === true, taskPresent: taskPresent(s) }))};
}

module.exports = { verifyGuestObservation };
