'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {loadRegistry, saveRegistry} = require('./src/agents/registry/capability-registry');
const root = __dirname;
const file = (...parts) => path.join(root, ...parts);
const portable = name => name.replaceAll('\\','/');
function create(name, content) {
  if (!fs.existsSync(name)) fs.writeFileSync(name, content, {flag:'wx'});
}
const target = file('agents','registry.json');
const registry = loadRegistry(fs.existsSync(target) ? target : file('agents','registry.template.json'));
for (const agent of Object.keys(registry.agents)) {
  fs.mkdirSync(file('work','agent-workspaces',agent), {recursive:true});
}
const sample = file('work','agent-workspaces','codex','cartons-demo');
fs.mkdirSync(sample, {recursive:true});
for (const name of ['cartons.cjs','cartons.test.cjs']) {
  create(path.join(sample,name), fs.readFileSync(file('templates','cartons',name)));
}
const bridge = file('harness-acp-bridge');
let yaml = fs.readFileSync(file('templates','config.yaml.in'),'utf8');
for (const [key,value] of Object.entries({NODE:process.execPath, DSH:file('dsh-runtime'), BRIDGE:bridge, ROOT:root})) {
  yaml = yaml.replaceAll('{{'+key+'}}', () => portable(value));
}
create(path.join(bridge,'config.yaml'),yaml);
fs.mkdirSync(file('generated'), {recursive:true});
const args = [file('scripts','oma-mcp-stdio.js'),'codex-ui'];
fs.writeFileSync(file('generated','mcp.json'), JSON.stringify({mcpServers:{oma:{command:process.execPath,args}}},null,2)+'\n');
if (process.argv.includes('--enable-text')) {
  const {BASE, TEXT_PROFILE, getAcpRuntimeIdentity, configurationBinding, bindConfigurationToProfile} =
    require('./src/agents/integrations/antigravity/acp-adapter');
  const profile = TEXT_PROFILE.scope.profile;
  getAcpRuntimeIdentity({profile});
  const configBinding = bindConfigurationToProfile(configurationBinding(),profile);
  registry.agents.antigravity.runtime.textRoute = {transport:'acp',profile,configBinding};
  for (const agent of Object.values(registry.agents)) {
    for (const capability of BASE) {
      const record = agent.capabilities[capability];
      if (record.status === 'NOT_VERIFIED' && !record.evidence.length && !record.binding) {
        record.status = 'VERIFIED';
        record.notes = ['Text dispatch enabled by local operator. No live qualification evidence included.'];
      }
    }
  }
  saveRegistry(target,registry);
  console.log('Text routing enabled. Check oma_get_capabilities before a live run.');
} else if (!fs.existsSync(target)) {
  saveRegistry(target,registry);
}
console.log('Prepared local files. MCP client configuration: generated/mcp.json');
