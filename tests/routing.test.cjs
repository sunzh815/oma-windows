'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const {AgentRuntimeRegistry} = require('../src/execution/runtime-registry');
const {createApplication} = require('../scripts/oma-mcp-stdio');
const template = require('../agents/registry.template.json');
const plan = require('../examples/api-review.json');
const {BASE} = require('../src/agents/integrations/antigravity/acp-adapter');

test('fresh clone has no grants, credentials or previous verification', () => {
  assert.equal(Object.keys(template.agents).length, 3);
  for (const agent of Object.values(template.agents)) {
    assert.equal(Object.keys(agent.capabilities).length, 16);
    assert.deepEqual(Object.keys(agent.runtime).sort(), ['adapter','executable','transport']);
    for (const record of Object.values(agent.capabilities)) {
      assert.deepEqual(record, {status:'NOT_VERIFIED', evidence:[], notes:[]});
    }
  }
});

test('real scheduler hands each result to the next stub worker', async (t) => {
  const previous = process.env.OMA_EXECUTION_TIMEOUT_MS;
  delete process.env.OMA_EXECUTION_TIMEOUT_MS;
  t.after(() => {
    if (previous !== undefined) process.env.OMA_EXECUTION_TIMEOUT_MS = previous;
  });
  const base = path.resolve(__dirname, '../work/tests');
  fs.mkdirSync(base,{recursive:true});
  const dir = fs.mkdtempSync(path.join(base,'routing-'));
  const registryPath = path.join(dir,'registry.json');
  const registry = structuredClone(template);
  const runtimeRegistry = new AgentRuntimeRegistry();
  const calls = [];
  for (const agent of Object.values(registry.agents)) {
    for (const key of BASE) agent.capabilities[key].status = 'VERIFIED';
    runtimeRegistry.register({agentId:agent.id,adapter:{
      run({prompt,timeoutMs}, {taskId}) {
        calls.push([agent.id,taskId,prompt,timeoutMs]);
        return {status:'SUCCESS',output:'receipt-'+taskId};
      }
    }});
  }
  fs.writeFileSync(registryPath,JSON.stringify(registry));
  const app = createApplication({registryPath,runtimeRegistry,runStoreDir:path.join(dir,'runs')});
  assert.equal(app.listTools().length,7);
  const validation = await app.callTool('oma_validate_plan',{plan});
  assert.equal(validation.valid,true);
  const result = await app.callTool('oma_run_plan',{plan});
  assert.deepEqual(calls.map(([agent,task]) => [agent,task]),plan.tasks.map(t=>[t.preferredAgent,t.taskId]));
  assert.deepEqual(calls.map(call => call[3]), [90_000, 90_000, 90_000]);
  assert.match(calls[1][2],/receipt-impact/);
  assert.match(calls[2][2],/receipt-migration/);
  const audit = await app.callTool('oma_get_task_result',{runId:result.runId,taskId:'audit'});
  assert.equal(audit.output,'receipt-audit');
});
