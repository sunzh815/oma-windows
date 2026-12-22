'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const {createApplication} = require('../scripts/oma-mcp-stdio');
const {OmaMcpStdioTransport} = require('../src/mcp/oma-mcp-stdio');
const {AgentRuntimeRegistry} = require('../src/execution/runtime-registry');
const {CodexProcessAdapter} = require('../src/agents/integrations/codex/adapter');
const {BASE,TEXT_PROFILE} = require('../src/agents/integrations/antigravity/acp-adapter');
const template = require('../agents/registry.template.json');
const plan = require('../examples/api-review.json');

test('MCP discovers models only after text admission and previews both workers', async t => {
  const root = path.resolve(__dirname,'../work/tests');
  fs.mkdirSync(root,{recursive:true});
  const dir = fs.mkdtempSync(path.join(root,'preview-'));
  const registryPath = path.join(dir,'registry.json');
  const registry = structuredClone(template);
  fs.writeFileSync(registryPath,JSON.stringify(registry));
  const runtimeRegistry = new AgentRuntimeRegistry();
  const codex = new CodexProcessAdapter({env:{}});
  runtimeRegistry.register({agentId:'codex',adapter:codex});
  runtimeRegistry.register({agentId:'antigravity',adapter:{textTransport:'acp',healthCheck:async()=>({ok:true,transportHealth:{acp:{available:true}}}),run(){throw Error('unexpected dispatch');}}});
  runtimeRegistry.register({agentId:'deepseek_harness',adapter:{run(){throw Error('unexpected dispatch');}}});
  const probes = [];
  function catalog(agent) {
    return async () => {
      probes.push(agent);
      return {models:[{id:agent+'-test',name:agent,levelControl:'select',levels:['low','medium','high']}]};
    };
  }
  t.mock.method(require('../src/mcp/agy-catalog'),'catalog',catalog('agy'));
  t.mock.method(require('../src/mcp/codex-catalog'),'makeCatalog',()=>catalog('codex'));
  t.mock.method(require('../src/mcp/resource-usage'),'makeUsage',()=>async()=>({}));
  const app = createApplication({registryPath,runtimeRegistry,runStoreDir:path.join(dir,'runs')});
  const transport = new OmaMcpStdioTransport(app);
  async function validate(input) {
    const reply = await transport.handle({jsonrpc:'2.0',id:1,method:'tools/call',
      params:{name:'oma_validate_plan',arguments:{plan:input}}});
    assert.equal(reply.error,undefined);
    return JSON.parse(reply.result.content[0].text);
  }
  assert.equal((await validate(plan)).valid,false);
  assert.deepEqual(probes,[]);
  for (const agent of Object.values(registry.agents)) {
    for (const key of BASE) agent.capabilities[key].status = 'VERIFIED';
  }
  registry.agents.antigravity.runtime.textRoute = {transport:'acp',profile:TEXT_PROFILE.scope.profile};
  fs.writeFileSync(registryPath,JSON.stringify(registry));
  const preview = await validate(plan);
  assert.equal(preview.valid,true,JSON.stringify(preview.errors));
  assert.deepEqual(probes.sort(),['agy','codex']);
  assert.equal(preview.resolvedAssignments[0].agy.model,'agy-test');
  assert.equal(preview.resolvedAssignments[2].codex.model,'codex-test');
  const bad = structuredClone(plan);
  bad.tasks[2].model = 'unavailable';
  assert.equal((await validate(bad)).errors[0].code,'CODEX_MODEL_UNAVAILABLE');
});
