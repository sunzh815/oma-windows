"use strict";

const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const { VERSION, FINGERPRINT } = require('./acp-client');
// The text-only lane has its own release pin. A CLI upgrade cannot qualify other transports.
function releaseFor(profile) {
  return profile === TEXT_PROFILE.scope.profile ? require('./adaptive-acp-client') : require('./acp-client');
}
const { resolveAntigravityExecutable } = require('../../../antigravity-executable');
const { AgyRuntimeHealth, isAgyAuthFailure } = require('./runtime-health');
const { makeReviewPrompt, parseReviewResponse, assessToolFreeObservability } = require('../../../workflow/tool-free-review');
const BASE = Object.freeze(['transport', 'structured_response', 'reasoning', 'timeout', 'cancel', 'process_cleanup', 'oma_task_execution']);
const REVIEW = Object.freeze(['review', 'tool_free_review']);
const SESSION_CONFIG = Object.freeze({ model: 'gemini-3.8-flash', thought_level: 'high' });
const REQUIRED_CONFIG = Object.freeze({ ...SESSION_CONFIG, mode: 'default' });
const SCOPE = Object.freeze({ profile: 'acp_tool_free_gemini38_high_v1', transport: 'acp', model: 'gemini-3.8-flash', thoughtLevel: 'high', includeDefaultCustomizations: false, tools: 'none', filesystem: 'none', command: 'none', maxConcurrency: 1, timeoutMs: 90000, slaMs: 60000, persistentSession: false, coordinator: false });
const LEGACY_PROFILE = Object.freeze({ scope: SCOPE, sessionConfig: SESSION_CONFIG, requiredConfig: REQUIRED_CONFIG });
const textSessionConfig = Object.freeze({ model: 'gemini-4-hydrogen', thought_level: 'high' });
const TEXT_PROFILE = Object.freeze({
  scope: Object.freeze({ ...SCOPE, profile: 'acp_text_gemini4_hydrogen_high_v1', model: textSessionConfig.model }),
  sessionConfig: textSessionConfig,
  requiredConfig: Object.freeze({ ...textSessionConfig, mode: 'default' }),
});
function profileForId(id) {
  if (id === SCOPE.profile) return LEGACY_PROFILE;
  if (id === TEXT_PROFILE.scope.profile) return TEXT_PROFILE;
  throw Object.assign(new Error('Unrecognized ACP session profile'), { code: 'ACP_SESSION_PROFILE_UNSUPPORTED' });
}
function bindConfigurationToProfile(baseConfig, id) {
  const profile = profileForId(id);
  if (profile === LEGACY_PROFILE) return baseConfig;
  const text = releaseFor(id);
  if (baseConfig.acpRelease?.version===VERSION && baseConfig.acpRelease.sha256===FINGERPRINT)
    baseConfig={...baseConfig, acpRelease:{version:text.VERSION,sha256:text.FINGERPRINT}};
  return { ...baseConfig, acpTextProfile: { id, requiredConfig: profile.requiredConfig } };
}
const rootDefault = path.resolve(__dirname, '../../../..');
const digest = file => `sha256:${crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')}`;
function configurationBinding() {
  if (!process.env.USERPROFILE) throw Object.assign(new Error('Normal USERPROFILE required'), { code: 'AUTH_ENV_UNKNOWN' });
  const files = Object.fromEntries(['antigravity-cli/settings.json', 'config/config.json'].map(relative => {
    const file = path.join(process.env.USERPROFILE, '.gemini', relative);
    return [relative, { path: file, sha256: digest(file) }];
  }));
  return { ...files, acpRelease: { version: VERSION, sha256: FINGERPRINT } };
}
function same(a, b) { return JSON.stringify(a) === JSON.stringify(b); }
function getAcpRuntimeIdentity({ executable = resolveAntigravityExecutable().executable, profile = SCOPE.profile } = {}) {
  const { VERSION, FINGERPRINT } = releaseFor(profile);
  if (digest(executable) !== `sha256:${FINGERPRINT}`) throw Object.assign(new Error('Pinned ACP executable changed'), { code: 'ACP_RUNTIME_FINGERPRINT_MISMATCH' });
  return { executable, version: VERSION, runtimeVersion: VERSION, runtimeFingerprint: `sha256:${FINGERPRINT}`, platform: process.platform, commandTool: 'agy acp;profile=' + profileForId(profile).scope.profile, transport: 'acp', adapter: 'AntigravityAcpAdapter', bindingStatus: 'VALID' };
}

class AntigravityAcpAdapter {
  constructor(options = {}) {
    this.root = path.resolve(options.root || rootDefault);
    this.registry = options.registry || {};
    this.executable = this.registry.executable && this.registry.executable !== 'agy' ? path.resolve(this.registry.executable) : undefined;
    this.qualification = options.qualification === true;
    this.workRoot = path.resolve(options.workRoot || path.join(this.root, 'work/agent-workspaces/antigravity-acp'));
    if (!this.workRoot.startsWith(path.join(this.root, 'work') + path.sep)) throw new Error('ACP workRoot must be inside project work');
    this.getProfileId = options.getProfileId || (() => options.textProfile ?? this.registry.profile ?? SCOPE.profile);
    this.identityProvider = options.identityProvider || (profile => getAcpRuntimeIdentity({ executable: this.executable, profile }));
    this.configProvider = options.configProvider || configurationBinding;
    this.approvedConfigBinding = options.approvedConfigBinding || (() => this.registry.configBinding);
    this.runner = options.runner;
    this.runtimeHealth = options.runtimeHealth || new AgyRuntimeHealth({ stateFile: path.join(this.root, 'work/runtime-health/antigravity-acp.json') });
    this.active = new Map();
  }
  healthCheck() {
    try {
      if (!this.runtimeHealth.canDispatch()) {
        const state = this.getRuntimeHealth();
        return this.unavailable(state.status === 'UNAVAILABLE' ? state.lastFailure?.code || 'ACP_RUNTIME_UNAVAILABLE' : 'AUTH_BLOCKED');
      }
      const approved = this.approvedConfigBinding();
      if (!this.qualification && !approved) return this.unavailable('ACP_CONFIG_NOT_APPROVED_OR_CHANGED');
      const profile = profileForId(this.getProfileId());
      const runtime = this.identityProvider(profile.scope.profile), config = bindConfigurationToProfile(this.configProvider(), profile.scope.profile);
      if (!this.qualification && !same(config, approved)) return this.unavailable('ACP_CONFIG_NOT_APPROVED_OR_CHANGED');
      return { status: 'SUCCESS', runtime, runtimeHealth: this.getRuntimeHealth(), scope: profile.scope };
    } catch (error) { return { status: 'ERROR', error: { code: error.code || 'ACP_RUNTIME_UNAVAILABLE', message: error.message } }; }
  }
  getRuntimeHealth() { return this.runtimeHealth.snapshot(); }
  get transport() { return 'acp'; }
  unavailable(reason) { return { status: 'ERROR', error: { code: 'AGENT_RUNTIME_UNAVAILABLE', reason, message: reason }, details: { code: 'AGENT_RUNTIME_UNAVAILABLE', reason, runtimeHealth: this.getRuntimeHealth() }, metadata: { transport: 'acp', attemptsCount: 0 } }; }
  cancel(taskId) { const entry = this.active.get(taskId); if (!entry || entry.signal.aborted) return false; entry.abort(); return true; }
  run(task, context) { return this.runTask(task, context); }
  async runTask(task, context = {}) {
    const denied = code => ({ status: 'ERROR', response: '', artifacts: [], usage: {}, error: { code, message: code } });
    if (typeof task?.taskId !== 'string' || !task.taskId || typeof task.prompt !== 'string' || !task.prompt.trim()) return denied('ACP_TASK_INVALID');
    const review = task.executionProfile === 'reviewer_safe';
    if (task.executionProfile && !review) return denied('ACP_EXECUTION_PROFILE_NOT_SUPPORTED');
    if ((context.requirements || []).some(capability => !BASE.includes(capability) && !(review && REVIEW.includes(capability)))) return denied('ACP_CAPABILITY_OUT_OF_SCOPE');
    if (['coordinator', 'planner'].includes(task.metadata?.role) || task.metadata?.nestedOmaRun) return denied('ACP_COORDINATOR_PRIVILEGE_DENIED');
    if (review && task.metadata?.reviewedOwnerAgentId === 'antigravity') return denied('REVIEW_OWNER_CONFLICT');
    if (this.active.has(task.taskId)) return denied('DUPLICATE_ACTIVE_TASK');
    const health = this.healthCheck(); if (health.status !== 'SUCCESS') return health;
    const profile = profileForId(health.scope.profile);
    if (profile === TEXT_PROFILE && (review || task.metadata?.role === 'reviewer' || context.metadata?.role === 'reviewer' || task.metadata?.reviewPackage)) return denied('ACP_EXECUTION_PROFILE_NOT_SUPPORTED');
    const timeoutMs = Math.min(task.timeoutMs ?? 90000, 90000);
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1000) return denied('ACP_DEADLINE_INVALID');
    let prompt = task.prompt, parsed = null;
    if (review) { try { prompt = makeReviewPrompt(task.metadata?.reviewPackage); } catch { return denied('REVIEW_PACKAGE_INVALID'); } }
    const controller = new AbortController(), abort = () => controller.abort();
    this.active.set(task.taskId, controller); context.abortSignal?.addEventListener('abort', abort, { once: true });
    if (context.abortSignal?.aborted) abort();
    this.runtimeHealth.markActive();
    let result;
    try {
      const beforeConfig = this.configProvider();
      const release = releaseFor(profile.scope.profile);
      result = await (this.runner || release.runAgyText)({ executable: health.runtime.executable || this.executable, expectedFingerprint: release.FINGERPRINT, workRoot: this.workRoot, prompt, timeoutMs, signal: controller.signal, auditResponse: true, boundedPrompt: review, includeDefaultCustomizations: false, sessionConfig: profile.sessionConfig, requiredSessionConfig: profile.requiredConfig, validateResponse: review ? text => { parsed = parseReviewResponse(text); return parsed.valid; } : undefined });
      if (!same(beforeConfig, this.configProvider()) || this.getProfileId() !== profile.scope.profile
        || (!this.qualification && !same(bindConfigurationToProfile(beforeConfig, profile.scope.profile), this.approvedConfigBinding()))) {
        result = { ...result, status: 'ERROR', response: '', error: { code: 'ACP_CONFIG_CHANGED_DURING_TASK', message: 'Configuration changed during task' } };
      }
      const toolFree = assessToolFreeObservability(result.metadata?.observability);
      if (result.status === 'SUCCESS' && (!toolFree.passed || !result.metadata?.lifecycle?.trustedTerminalResult || !result.metadata?.settled)) result = { ...result, status: 'ERROR', response: '', error: { code: 'ACP_EXECUTION_EVIDENCE_INVALID', message: 'Trusted tool-free lifecycle evidence is required' } };
      if (result.error && ['AUTH_REQUIRED', 'SESSION_INVALID', 'INTERACTIVE_INPUT_REQUIRED', 'PERMISSION_REQUIRED'].includes(result.error.code)) result.error = { ...result.error, code: `AGY_${result.error.code}` };
      if (result.status === 'SUCCESS') this.runtimeHealth.markSuccess();
      else if (isAgyAuthFailure(result.error)) this.runtimeHealth.markAuthBlocked(result.error);
      else this.runtimeHealth.markDegraded(result.error);
      return { ...result, taskId: task.taskId, artifacts: [], usage: {}, metadata: { ...result.metadata, scope: profile.scope, reviewParsed: parsed, toolFree, runtimeHealth: this.getRuntimeHealth(), attemptsCount: 1, transport: 'acp', cwdPolicy: 'HOST_EMPTY_ISOLATED_WORKSPACE' } };
    } catch (error) {
      this.runtimeHealth.markDegraded(error);
      return denied(error.code || 'ACP_RUNTIME_ERROR');
    } finally { this.active.delete(task.taskId); context.abortSignal?.removeEventListener('abort', abort); }
  }
}
module.exports = { AntigravityAcpAdapter, getAcpRuntimeIdentity, configurationBinding, bindConfigurationToProfile, profileForId, TEXT_PROFILE, BASE, REVIEW, SCOPE, SESSION_CONFIG, REQUIRED_CONFIG, digest };
