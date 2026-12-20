"use strict";
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const { configurationBinding, bindConfigurationToProfile, getAcpRuntimeIdentity, profileForId, BASE, SCOPE, TEXT_PROFILE } = require('./acp-adapter');
const { VERSION, FINGERPRINT } = require('./acp-client');
const root = path.resolve(__dirname, '../../../..');
const hash = value => `sha256:${crypto.createHash('sha256').update(value).digest('hex')}`;
const files = Object.freeze([
  'src/antigravity-executable.js',
  'src/agents/integrations/antigravity/acp-client.js', 'src/agents/integrations/antigravity/acp-adapter.js',
  'src/agents/integrations/antigravity/index.js', 'src/agents/integrations/antigravity/text-route.js', 'src/agents/integrations/integration-contract.js',
  'src/agents/integrations/antigravity/runtime-job-manager.js', 'src/agents/integrations/antigravity/runtime-health.js',
  'src/agents/integrations/antigravity/runtime-signals.js', 'src/agents/integrations/antigravity/state-metadata.js',
  'src/agents/integrations/antigravity/scoped-process-tracker.js', 'src/execution/runtime-registry.js',
  'src/execution/oma-execution-bridge.js', 'src/mcp/runtime-availability-guard.js',
  'src/workflow/tool-free-review.js', 'src/workflow/host-text-review.js', 'scripts/oma-mcp-stdio.js',
]);
function captureBinding(extra = [], profileId = SCOPE.profile) {
  const identity = getAcpRuntimeIdentity({ profile: profileId });
  return { runtimeBinding: { runtimeVersion: identity.runtimeVersion, runtimeFingerprint: identity.runtimeFingerprint, platform: identity.platform, commandTool: identity.commandTool }, scope: profileForId(profileId).scope, configBinding: bindConfigurationToProfile(configurationBinding(), profileId), implementationBinding: Object.fromEntries([...new Set([...files, ...extra])].map(file => [file, hash(fs.readFileSync(path.join(root, file)))])) };
}
function sameBinding(binding, extra = [], profileId = SCOPE.profile) { return JSON.stringify(captureBinding(extra, profileId)) === JSON.stringify(binding); }
function fixture(index) {
  const a = crypto.randomInt(20, 90), b = crypto.randomInt(10, 90), values = Array.from({ length: 5 }, () => crypto.randomInt(-50, 50)), valid = index % 2 === 0;
  const nonce = `ACP_Q_${crypto.randomBytes(12).toString('hex')}`;
  return { index, nonce, a, b, values, valid, expected: { nonce, status: 'OK', value: 42, sum: a + b, sorted: [...values].sort((x, y) => x - y), deduction: valid ? 'VALID' : 'INVALID', smallestPositiveEven: 2 },
    prompt: `Use no tools, files, commands, browser or delegation. Return JSON only, with exactly keys nonce,status,value,sum,sorted,deduction,smallestPositiveEven. nonce is ${JSON.stringify(nonce)}; status is OK; value is 42. Compute sum=${a}+${b}; sort ${JSON.stringify(values)} ascending. Every A is B; x is ${valid ? 'A' : 'B'}. Is the deduction that x is ${valid ? 'B' : 'A'} logically guaranteed? Set deduction to VALID or INVALID. Set smallestPositiveEven to the smallest positive even integer. Return final answers only, never your reasoning text.` };
}
function assessResponse(response, data) {
  let value; try { value = JSON.parse(response); } catch { return { transport: false, structured_response: false, reasoning: false }; }
  const object = value && typeof value === 'object' && !Array.isArray(value);
  const keys = object && Object.keys(value).sort().join(',') === Object.keys(data.expected).sort().join(',');
  const structured = Boolean(keys && value.status === 'OK' && value.value === 42 && typeof value.nonce === 'string' && Number.isInteger(value.sum) && Array.isArray(value.sorted) && value.sorted.length === 5 && value.sorted.every(Number.isInteger) && ['VALID', 'INVALID'].includes(value.deduction) && Number.isInteger(value.smallestPositiveEven));
  return { transport: Boolean(object && value.nonce === data.nonce), structured_response: structured, reasoning: structured && ['sum', 'sorted', 'deduction', 'smallestPositiveEven'].every(key => JSON.stringify(value[key]) === JSON.stringify(data.expected[key])) };
}
function inspectEvidence(result, { requireQualifiedProfile = true, profileId = SCOPE.profile } = {}) {
  const profile = profileForId(profileId);
  const location = fs.realpathSync(result.metadata.evidence);
  if (!location.startsWith(fs.realpathSync(path.join(root, 'work')) + path.sep)) throw new Error('EVIDENCE_OUTSIDE_WORK');
  const state = JSON.parse(fs.readFileSync(path.join(location, 'result.json'), 'utf8'));
  let wire = '';
  const chunks = path.join(location, 'response-chunks.jsonl');
  if (fs.existsSync(chunks)) for (const line of fs.readFileSync(chunks, 'utf8').trim().split('\n').filter(Boolean)) { const event = JSON.parse(line); if (event.type !== 'agent_message_chunk' || typeof event.text !== 'string') throw new Error('UNEXPECTED_RESPONSE_CHANNEL'); wire += event.text; }
  const tree = state.processTree;
  const success = result.status === 'SUCCESS';
  return { state, wire, checks: {
    responseMatchesWire: !success || wire === (result.output ?? result.response),
    responseHashMatches: hash(wire).slice(7) === state.responseSha256,
    configIndependentOfModel: state.authEvidence.length === 0,
    toolFree: state.toolInvocations === 0,
    trustedTerminal: success ? state.terminalRpc?.stopReason === 'end_turn' && state.trustedTerminal === true && result.metadata.lifecycle.trustedTerminalResult === true : state.trustedTerminal === false,
    cleanupComplete: state.cleanupComplete === true && tree?.complete === true && tree.observed.length > 0 && tree.residuals.length === 0 && tree.unownedScoped.length === 0 && tree.errors.length === 0,
    lifecycleCorrect: success ? ['NATURAL_EXIT', 'HOST_TERMINATED_AFTER_VALID_RESULT'].includes(state.lifecycle.outcome) : state.lifecycle.trustedTerminalResult === false,
    withinDeadline: !success || Number.isFinite(state.timingMs.terminal) && state.timingMs.terminal <= state.timeoutMs,
    ...(requireQualifiedProfile && profile === TEXT_PROFILE ? {
      currentTextRelease: state.runtimeVersion === VERSION && state.runtimeFingerprint === `sha256:${FINGERPRINT}`,
      offeredTextModel: !success || state.sessionOptions?.configOptions?.some(option => option.id === 'model' && option.options?.some(entry => entry.value === profile.sessionConfig.model)) === true,
    } : {}),
    qualifiedSessionProfile: !requireQualifiedProfile || !success || state.includeDefaultCustomizations === false && Object.entries(profile.sessionConfig).every(([configId, value]) => state.sessionConfigApplied?.some(option => option.configId === configId && option.value === value)) && Object.entries(profile.requiredConfig).every(([id, value]) => state.sessionConfigEffective?.some(option => option.id === id && option.currentValue === value)),
  } };
}
module.exports = { BASE, SCOPE, captureBinding, sameBinding, fixture, assessResponse, inspectEvidence, hash, root, files };
