// Text-selection transport derived from the release-pinned acp-client.js.
// Keep lifecycle and protocol checks aligned. Only progress deadlines differ.
"use strict";

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { performance } = require('node:perf_hooks');
const { resolveAntigravityExecutable } = require('../../../antigravity-executable');
const root = path.resolve(__dirname, '../../../..');
const { defaultInspectProcess, defaultForceKillTree } = require('./runtime-job-manager');
const { listAgyProcesses } = require('./state-metadata');
const { ScopedProcessTracker, sameProcess } = require('./scoped-process-tracker');
const { detectInteractiveState, isLocationEligibilityRejection, redactDiagnosticText } = require('./runtime-signals');

const {watchProgress,limits,track}=require('./progress-deadline');
const VERSION = '1.6.1';
const FINGERPRINT = 'd198efc2f2b164e5f8662646967354df2ff73f7d36180ff4d5d9833a2190060b';
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const failure = (code, message = code) => Object.assign(new Error(message), { code });

const leaseName = process.platform === 'win32' ? `\\\\.\\pipe\\oma-agy-text-${sha(root.toLowerCase()).slice(0, 16)}` : path.join(root, 'work/agy-acp-text.sock');

async function claimLease(name = leaseName) {
  const server = net.createServer(socket => socket.destroy());
  try {
    await new Promise((resolve, reject) => {
      server.on('error', reject);
      server.listen({ path: name, exclusive: true }, resolve);
    });
  } catch (error) {
    throw failure(error.code === 'EADDRINUSE' ? 'AGY_TEXT_CLIENT_BUSY' : 'AGY_TEXT_LEASE_UNAVAILABLE');
  }
  return () => new Promise(resolve => server.close(resolve));
}

async function runAgyText(options = {}) {
  const release = await claimLease(options.leaseName);
  try { return await executeAgyText(options); }
  finally { await release(); }
}

async function executeAgyText(options = {}) {
  const { prompt, signal, timeoutMs = 90000 } = options;
  if (typeof prompt !== 'string' || !prompt.trim() || Buffer.byteLength(prompt) > 65536) throw failure('INVALID_PROMPT');
  const budget=limits(timeoutMs,options.explicitTimeout);
  const executable = options.executable || resolveAntigravityExecutable().executable;
  const bytes = fs.readFileSync(executable);
  if (sha(bytes) !== (options.expectedFingerprint || FINGERPRINT)) throw failure('RUNTIME_FINGERPRINT_MISMATCH');
  const inspect = options.inspectProcess || defaultInspectProcess;
  const inventory = options.listProcesses || listAgyProcesses;
  const forceKill = options.forceKillTree || defaultForceKillTree;
  if ((await inventory()).length) throw failure('AGY_PROCESS_BUSY');
  const workRoot = path.resolve(options.workRoot || path.join(root, 'work/agy-acp-text'));
  fs.mkdirSync(workRoot, { recursive: true });
  const evidence = fs.mkdtempSync(path.join(workRoot, 'request-'));
  const cwd = path.join(evidence, 'workspace'); fs.mkdirSync(cwd);
  const processTracker = options.processTracker || new ScopedProcessTracker(cwd);
  const state = { schemaVersion: 1, profile: 'acp_tool_free_text_v1', runtimeVersion: VERSION, runtimeFingerprint: `sha256:${sha(bytes)}`, clientImplementationSha256: sha(fs.readFileSync(__filename)), startedAt: new Date().toISOString(), timeoutMs, promptSha256: sha(prompt), promptBytes: Buffer.byteLength(prompt), stage: 'PRESTART', events: [], error: null, exit: null, trustedTerminal: false, toolInvocations: 0, authEvidence: [], cleanupComplete: false, timingMs: {} };
  let response = '', sessionId = null, promptEnded = false, terminalRpcSeen = false, introspected = false, fatal = null, child = null, identity = null, closed = false, stdoutTail = '', stderrTail = '', seq = 0, deadline = null, observerTimer = null;
  let untrack;
  const pending = new Map();
  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);
  const save = () => fs.writeFileSync(path.join(evidence, 'result.json'), JSON.stringify({ ...state, responseSha256: sha(response), responseBytes: Buffer.byteLength(response) }, null, 2) + '\n');
  const rejectPending = error => { for (const request of pending.values()) request.reject(error); pending.clear(); };
  const fail = (code, message) => { fatal ||= failure(code, message); rejectPending(fatal); if (child && !closed) child.stdin.end(); };
  const write = message => { if (!closed && child && !child.stdin.destroyed) child.stdin.write(JSON.stringify(message) + '\n'); };
  const request = (method, params) => {
    if (fatal) return Promise.reject(fatal);
    if (closed) return Promise.reject(failure('ACP_PROCESS_EXITED'));
    return new Promise((resolve, reject) => { const id = ++seq; pending.set(id, { method, resolve, reject }); write({ jsonrpc: '2.0', id, method, params }); });
  };
  const interactive = value => {
    const observed = detectInteractiveState(value);
    if (observed && !state.authEvidence.length) { state.authEvidence.push({ status: observed.status, atMs: elapsed() }); fail(observed.status); }
  };
  const requiredConfigMatches = config => Object.entries(options.requiredSessionConfig || {}).every(([id, value]) => config?.some(option => option.id === id && option.currentValue === value));
  const receive = line => {
    if (!line.trim() || fatal || (deadline && !deadline.check())) return;
    let message;
    try { message = JSON.parse(line); } catch { fail('INVALID_ACP_STREAM'); return; }
    if (!message || typeof message !== 'object' || Array.isArray(message) || message.jsonrpc !== '2.0') { fail('INVALID_ACP_STREAM'); return; }
    if (message.id !== undefined && !message.method) {
      const waiter = pending.get(message.id); if (!waiter) { fail('UNEXPECTED_RPC_RESPONSE'); return; }
      pending.delete(message.id);
      if (message.error) {
        interactive(message.error.message || '');
        const code = isLocationEligibilityRejection(message.error.message) ? 'AGY_ELIGIBILITY_ERROR' : 'ACP_REQUEST_FAILED';
        const error = failure(code, redactDiagnosticText(message.error.message || 'ACP error'));
        error.rpcCode = message.error.code; fatal ||= error; waiter.reject(fatal); rejectPending(fatal);
      } else {
        if (waiter.method === 'session/prompt') terminalRpcSeen = message.result?.stopReason === 'end_turn';
        waiter.resolve(message.result);
      }
      return;
    }
    if (message.id !== undefined && message.method) {
      state.toolInvocations++;
      if (message.method === 'session/request_permission') write({ jsonrpc: '2.0', id: message.id, result: { outcome: { outcome: 'cancelled' } } });
      else write({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Client tools are disabled in this text-only client.' } });
      fail('TOOL_FREE_POLICY_VIOLATION'); return;
    }
    if (message.method !== 'session/update') return;
    if (sessionId && message.params?.sessionId !== sessionId) { fail('SESSION_MISMATCH'); return; }
    const update = message.params?.update || {};
    const type = typeof update.sessionUpdate === 'string' ? update.sessionUpdate : 'UNKNOWN';
    if (Array.isArray(update.configOptions)) {
      state.sessionConfigEffective = update.configOptions;
      if (state.stage === 'PROMPT' && !requiredConfigMatches(update.configOptions)) { fail('SESSION_CONFIG_DRIFT'); return; }
    }
    if (state.stage==='PROMPT' && sessionId && !promptEnded && !terminalRpcSeen)
      deadline.progress(update);
    state.events.push({ type, atMs: elapsed() });
    state.timingMs.firstEvent ??= elapsed();
    if (['tool_call', 'tool_call_update'].includes(type)) { state.toolInvocations++; fail('TOOL_FREE_POLICY_VIOLATION'); return; }
    if (type === 'agent_message_chunk') {
      if (state.stage !== 'PROMPT' || promptEnded || update.content?.type !== 'text' || typeof update.content.text !== 'string') { fail('UNEXPECTED_RESPONSE_CONTENT'); return; }
      response += update.content.text;
      state.timingMs.firstModelContent ??= elapsed();
      if (options.auditResponse === true) fs.appendFileSync(path.join(evidence, 'response-chunks.jsonl'), JSON.stringify({ atMs: elapsed(), type: 'agent_message_chunk', text: update.content.text }) + '\n');
      if (Buffer.byteLength(response) > 262144) fail('RESPONSE_LIMIT_EXCEEDED');
    }
    // No thought content, tool parameters, auth URLs or credential bodies are saved.
  };
  const onAbort = () => {
    if (sessionId) write({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } });
    fail('CANCELLED');
  };
  if (signal?.aborted) fatal = failure('CANCELLED');
  if (signal) signal.addEventListener('abort', onAbort, { once: true });
  let closePromise = Promise.resolve();
  try {
    if (fatal) throw fatal;
    state.stage = 'SPAWN'; save();
    state.timingMs.spawnRequested = elapsed();
    const argv = ['acp', '--stdio', '--sandbox'];
    if (options.includeDefaultCustomizations === false) argv.push('--include-default-customizations=false');
    state.includeDefaultCustomizations = options.includeDefaultCustomizations !== false;
    const spawnStartedAt = Date.now();
    child = (options.spawnProcess || spawn)(executable, argv, { cwd, env: { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' }, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const spawnReturnedAt = Date.now();
    const matchesRoot = row => {
      const createdAt = Date.parse(row?.creationDate);
      return Number.isInteger(child.pid) && child.pid > 0 && row?.pid === child.pid && row.parentPid === process.pid
        && createdAt >= spawnStartedAt && createdAt <= spawnReturnedAt;
    };
    processTracker.start(child.pid, () => !closed, matchesRoot);
    child.stdin.on('error', error => fail('ACP_STDIN_FAILED', error.message));
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      state.timingMs.firstStdout ??= elapsed();
      stdoutTail += chunk;
      if (Buffer.byteLength(stdoutTail) > 1048576) { stdoutTail = ''; fail('STREAM_LIMIT_EXCEEDED'); return; }
      const lines = stdoutTail.split(/\r?\n/); stdoutTail = lines.pop(); lines.forEach(receive);
    });
    child.stderr.on('data', chunk => {
      state.timingMs.firstStderr ??= elapsed();
      stderrTail = (stderrTail + chunk).slice(-65536);
      const denial = stderrTail.split(/\r?\n/).slice(0, -1).find(isLocationEligibilityRejection);
      if (denial) fail('AGY_ELIGIBILITY_ERROR', denial.trim());
      else interactive(stderrTail);
    });
    child.once('error', error => fail('ACP_SPAWN_FAILED', error.message));
    closePromise = new Promise(resolve => child.once('close', (exitCode, processSignal) => {
      closed = true;
      if (stdoutTail.trim()) receive(stdoutTail);
      const finalLine = stderrTail.split(/\r?\n/).pop();
      if (isLocationEligibilityRejection(finalLine)) fail('AGY_ELIGIBILITY_ERROR', finalLine.trim());
      state.exit = { exitCode, signal: processSignal, atMs: elapsed() };
      state.timingMs.processExit = elapsed();
      if (!terminalRpcSeen && !introspected) fail('ACP_PROCESS_EXITED');
      resolve();
    }));
    deadline = watchProgress({clock:elapsed,budget,expire(code){
      if (sessionId && state.stage==='PROMPT') write({jsonrpc:'2.0',method:'session/cancel',params:{sessionId}});
      fail(code);
    }});
    if(options.runId && options.taskId) untrack=track(options.runId,options.taskId,
      ()=>({stage:state.stage,...deadline.snapshot()}));
    const inspected = await inspect(child.pid);
    if (matchesRoot(inspected) && processTracker.recordInspectedRoot(inspected)) identity = inspected;
    state.processIdentityObserved = Boolean(identity);
    if (fatal) throw fatal;
    if (!identity) throw failure('ACP_PROCESS_IDENTITY_UNVERIFIED');
    state.stage = 'INITIALIZE'; save();
    state.timingMs.initializeRequested = elapsed();
    const initialized = await request('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: 'oma-tool-free-text-client', version: '0.1.0' } });
    if (initialized?.protocolVersion !== 1) throw failure('UNSUPPORTED_ACP_VERSION');
    if (initialized.agentInfo?.version !== VERSION) throw failure('SERVER_VERSION_MISMATCH');
    state.timingMs.initialized = elapsed();
    state.stage = 'SESSION_NEW'; save();
    state.timingMs.sessionRequested = elapsed();
    const session = await request('session/new', { cwd, mcpServers: [] });
    if (typeof session?.sessionId !== 'string' || !session.sessionId) throw failure('INVALID_SESSION_ID');
    sessionId = session.sessionId;
    state.timingMs.sessionReady = elapsed();
    state.sessionOptions = { models: session.models || null, modes: session.modes || null, configOptions: (session.configOptions || []).map(item => ({ id: item.id, name: item.name, category: item.category, type: item.type, currentValue: item.currentValue, options: item.options })) };
    state.sessionConfigApplied = [];
    let currentOptions = state.sessionOptions.configOptions;
    for (const [configId, value] of Object.entries(options.sessionConfig || {})) {
      if (!['model', 'thought_level'].includes(configId) || typeof value !== 'string') throw failure('SESSION_CONFIG_OUT_OF_SCOPE');
      const declared = currentOptions.find(item => item.id === configId);
      if (!declared || !declared.options?.some(option => option.value === value)) throw failure('SESSION_CONFIG_NOT_SUPPORTED');
      const configured = await request('session/set_config_option', { sessionId, configId, value });
      const actual = configured?.configOptions?.find(item => item.id === configId);
      if (!actual || actual.currentValue !== value) throw failure('SESSION_CONFIG_NOT_CONFIRMED');
      currentOptions = configured.configOptions;
      state.sessionConfigApplied.push({ configId, value });
    }
    state.sessionConfigEffective = currentOptions;
    if (!requiredConfigMatches(currentOptions)) throw failure('SESSION_CONFIG_NOT_CONFIRMED');
    if (options.inspectSessionOnly === true) { introspected = true; promptEnded = true; state.stage = 'INSPECTED'; }
    else {
    state.stage = 'PROMPT'; save();
    state.timingMs.promptRequested = elapsed();
    const message = options.boundedPrompt === true ? prompt : `This is a tool-free text session. Do not read files, run commands, use MCP, browse, delegate, or request permissions. Answer only the supplied text.\n\n${prompt}`;
    const result = await request('session/prompt', { sessionId, prompt: [{ type: 'text', text: message }] });
    state.timingMs.terminal = elapsed();
    state.terminalRpc = { stopReason: result?.stopReason ?? null };
    promptEnded = true;
    if (fatal) throw fatal;
    if (result?.stopReason !== 'end_turn' || !response.trim()) throw failure('NO_VALID_TERMINAL_RESULT');
    if (options.validateResponse && options.validateResponse(response) !== true) throw failure('RESPONSE_VALIDATION_FAILED');
    state.trustedTerminal = true;
    state.stage = 'TERMINAL';
    }
  } catch (error) {
    fatal ||= error;
    state.error = { code: fatal.code || 'ACP_CLIENT_ERROR', message: redactDiagnosticText(fatal.message), stage: state.stage };
  } finally {
    deadline?.stop();
    untrack?.();
    state.deadline=deadline?.snapshot();
    if (signal) signal.removeEventListener('abort', onAbort);
    let hostTerminated = false, forced = false;
    if (child) {
      if (!child.stdin.destroyed) child.stdin.end();
      const grace = options.cleanupGraceMs ?? 2000;
      await Promise.race([closePromise, new Promise(resolve => { observerTimer = setTimeout(resolve, grace); })]); clearTimeout(observerTimer);
      if (!closed) { hostTerminated = true; child.kill('SIGTERM'); }
      await Promise.race([closePromise, new Promise(resolve => { observerTimer = setTimeout(resolve, grace); })]); clearTimeout(observerTimer);
      const current = await inspect(child.pid);
      if (sameProcess(current, identity)) { forced = true; await forceKill(child.pid); }
      await Promise.race([closePromise, new Promise(resolve => { observerTimer = setTimeout(resolve, grace); })]); clearTimeout(observerTimer);
      try {
        state.processTree = await processTracker.finish();
        const rootObserved = state.processTree.observed.some(row => sameProcess(row, identity));
        state.cleanupComplete = closed && rootObserved && state.processTree.complete && (await inventory()).length === 0;
      } catch { state.cleanupComplete = false; }
    } else state.cleanupComplete = true;
    if (!state.cleanupComplete && !state.error) state.error = { code: 'CLEANUP_FAILED', message: 'Process cleanup could not be verified.', stage: state.stage };
    if (fatal && !state.error) state.error = { code: fatal.code || 'ACP_CLIENT_ERROR', message: redactDiagnosticText(fatal.message), stage: state.stage };
    state.lifecycle = { outcome: state.trustedTerminal && !fatal ? (hostTerminated ? 'HOST_TERMINATED_AFTER_VALID_RESULT' : 'NATURAL_EXIT') : (hostTerminated || forced ? 'FORCED_CLEANUP_WITHOUT_RESULT' : 'NATURAL_EXIT'), forced, trustedTerminalResult: state.trustedTerminal && !fatal };
    state.status = !state.error && !fatal && introspected && state.cleanupComplete ? 'INSPECTED' : !state.error && !fatal && state.trustedTerminal && state.cleanupComplete ? 'SUCCESS' : (fatal?.code === 'CANCELLED' ? 'CANCELLED' : state.deadline?.reason && state.deadline.reason === fatal?.code ? 'TIMEOUT' : 'ERROR');
    state.finishedAt = new Date().toISOString(); state.durationMs = elapsed(); save();
    state.timingMs.cleanupComplete = elapsed(); save();
  }
  return { status: state.status, response: state.status === 'SUCCESS' ? response : '', error: state.error, durationMs: state.durationMs, exitCode: state.exit?.exitCode ?? null, metadata: { deadline:state.deadline,evidence, runtimeVersion: VERSION, runtimeFingerprint: state.runtimeFingerprint, toolFree: { passed: state.toolInvocations === 0 }, lifecycle: state.lifecycle, settled: state.cleanupComplete, authEvidenceCount: state.authEvidence.length, eventCount: state.events.length, profile: state.profile, timingMs: state.timingMs, processTree: { complete: state.processTree?.complete === true, observedCount: state.processTree?.observed?.length || 0, residualCount: state.processTree?.residuals?.length || 0 }, trackedPidResidual: !state.cleanupComplete, noResidualProcesses: state.cleanupComplete, observability: { mode: 'acp-events', eventCount: state.events.length, toolInvocationEvents: state.toolInvocations ? [{ type: 'POLICY_VIOLATION' }] : [] } } };
}

module.exports = { runAgyText, VERSION, FINGERPRINT };
