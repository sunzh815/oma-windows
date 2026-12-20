'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {validateProposal} = require('../src/agents/integrations/antigravity/desktop-delivery');
const {normalizeAnalysisContract} = require('../src/execution/analysis-contract');
const {normalizeSessionContract} = require('../src/execution/session-contract');
const grant = {workerContract:{outputs:['sample.js']},writeFiles:[{path:'sample.js',allowDelete:false}]};
const proposal = files=>validateProposal(JSON.stringify({files}), grant);
test('only the named output is accepted',()=>{
  const good=[{path:'sample.js',text:'export const x=1;'}];
  assert.deepEqual(proposal(good),good);
  for(const files of [[{path:'../outside.js',text:'x'}],[{path:'sample.js',text:'x',command:'dir'}],
    [...good,...good],[],[{path:'sample.js',text:'x'.repeat(131073)}]])assert.throws(()=>proposal(files));
});
test('source and session limits',()=>{
  for(const name of ['.env','../sample.js','credentials.js','test.ps1'])assert.throws(()=>normalizeAnalysisContract({workspace:'sample',sourceFiles:[name]}));
  assert.throws(()=>normalizeSessionContract({followUps:['A','B','C','D']}));
  assert.throws(()=>normalizeSessionContract({followUps:['A'],sessionId:'external'}));
});
test('project operations are allowlisted',async()=>{
  const app=require('./oma-mcp-stdio').createApplication({registryPath:require('node:path').resolve(__dirname,'../agents/registry.template.json')});
  for(const projectOperations of [{project:'unregistered',operations:['command'],goal:'test'},{project:'cartons',operations:['shell'],goal:'test'}])
    await assert.rejects(()=>app.callTool('oma_validate_plan',{plan:{projectOperations}}));
  await assert.rejects(()=>app.callTool('oma_validate_plan',{plan:{projectOperations:{project:'cartons',operations:['command','test_execution'],goal:'Check syntax and run regression tests.'}}}));
});
