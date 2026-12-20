"use strict";
// The Host uses the tool-disabled launch for bounded work. The optional MCP
// broker below is configured separately by the scoped-read diagnostic.
const DISABLED = Object.freeze(['shell_tool', 'unified_exec', 'apps', 'plugins', 'remote_plugin', 'multi_agent', 'multi_agent_v2', 'browser_use', 'browser_use_external', 'computer_use', 'view_image', 'image_generation', 'hooks', 'memories', 'goals', 'skill_search', 'skill_mcp_dependency_install', 'tool_suggest', 'shell_snapshot', 'code_mode', 'code_mode_host']);
function restrictedArgs(args) {
  if (!Array.isArray(args) || args[0] !== 'exec' || !args.includes('--ignore-user-config') || !args.includes('--ignore-rules')
    || args[args.indexOf('-s') + 1] !== 'read-only' || args.includes('--approve-for-me') || args.some(a => a.startsWith('--dangerously-')))
    throw new Error('RESTRICTED_DIAGNOSTIC_REQUIRES_READ_ONLY');
  const actual = [...args];
  const config = ['approval_policy="never"', 'web_search="disabled"', 'project_doc_max_bytes=0', 'features.skip_host_skill_discovery=true', ...DISABLED.map(f => `features.${f}=false`)];
  actual.splice(actual.length - 1, 0, ...config.flatMap(c => ['-c', c]));
  return actual;
}
function eventKind(event) {
  if (['thread.started', 'turn.started', 'turn.completed'].includes(event.type)) return 'lifecycle';
  if (event.type === 'item.completed' && ['agent_message', 'reasoning'].includes(event.item?.type)) return 'text';
  if (event.type === 'item.completed' && event.item?.type === 'error'
    && (/^Under-development features enabled: skip_host_skill_discovery\./.test(event.item.message)
      || event.item.message === 'Code Mode is unavailable because code-mode host is disabled. Code mode will fail closed; enable `features.code_mode_host` and install `codex-code-mode-host`.')) return 'expectedDisabledFeatureNotice';
  return 'unexpected';
}
function workspaceArgs(args) {
  const workerTools = new Set(['shell_tool', 'unified_exec', 'code_mode', 'code_mode_host']);
  const flags = ['web_search="disabled"', 'project_doc_max_bytes=0', 'features.skip_host_skill_discovery=true',
    ...DISABLED.filter(name => !workerTools.has(name)).map(name => `features.${name}=false`)];
  const actual = [...args];
  actual.splice(actual.length - 1, 0, ...flags.flatMap(value => ['-c', value]));
  return actual;
}
function brokerArgs(args, { node, entrypoint, contract, audit, guard }) {
  const path = require('node:path');
  if (![node, entrypoint, contract, audit, guard].every(p => typeof p === 'string' && path.isAbsolute(p) && !/[\x00-\x1f]/.test(p))) throw new Error('ABSOLUTE_HOST_PATHS_REQUIRED');
  const actual = restrictedArgs(args);
  const config = `mcp_servers.oma_workspace={command=${JSON.stringify(node)},args=${JSON.stringify([entrypoint, contract, audit, guard])},enabled=true,enabled_tools=["read_file","list_files","search_text"],startup_timeout_sec=5,tool_timeout_sec=5}`;
  // Current CLI routes MCP through Code Mode. Keep shell/filesystem features off;
  // only the isolated orchestration host is enabled for this three-tool candidate.
  actual.splice(actual.length - 1, 0, '-c', 'features.code_mode_host=true', '-c', config);
  return actual;
}
module.exports = { DISABLED, restrictedArgs, workspaceArgs, brokerArgs, eventKind };
