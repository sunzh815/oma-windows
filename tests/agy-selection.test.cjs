'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {select,parseCatalog}=require('../src/plan/agy-text-policy');
const template={role:'owner',preferredAgent:'antigravity',requires:['reasoning'],goal:'翻译这段话',dependsOn:[]};
function inventory(defs,defaultModel) {
  return parseCatalog({
    configOptions:[{id:'model',currentValue:defaultModel,options:Object.keys(defs).map(value=>({name:value,value}))}],
    models:{availableModels:Object.entries(defs).flatMap(([id,levels])=>(levels.length?levels:['']).map(l=>({modelId:l?id+'-'+l:id})))}
  });
}
const all=['low','medium','high','xhigh'];
const defs={'gemini-4-neon':all,'gemini-4-hydrogen':all,'gemini-4-carbon':all.slice(0,3),'gemini-helium':all,
 'claude-opus-5-5':all.slice(0,3),'claude-sonnet-5-5':all.slice(0,3),'gemini-pro-orchestrator-neon':[],'gemini-pro-orchestrator':[]};
const live=inventory(defs,'gemini-4-neon');
const route=(opts={},models=live)=>select({...template,...opts},'antigravity',true,models);
test('model affinity depends on task type, separate from difficulty',()=>{
 for(const [goal,id,depth] of [['仅返回两个单词','gemini-4-hydrogen','low'],['审计 API 兼容性','claude-opus-5-5','high'],
  ['分析并发根因','gemini-4-neon','high'],['重写一篇架构文档','gemini-helium','high'],['代码补丁','claude-sonnet-5-5','medium'],
  ['调研资料','gemini-4-carbon','medium'],['拆分任务','gemini-pro-orchestrator-neon',null],['形式化证明','gemini-4-neon','xhigh']]){
   const r=route({goal}); assert.deepEqual([r.model,r.thoughtLevel],[id,depth]);
 }
});
test('manual selection by ID, short name and independent thinking overrides',()=>{
 for(const model of Object.keys(defs))assert.equal(route({model}).model,model);
 assert.equal(route({model:'Neon'}).thoughtLevel,'low');
 assert.equal(route({model:'Gemini Hydrogen'}).model,'gemini-4-hydrogen');
 assert.equal(route({thoughtLevel:'high'}).modelSource,'auto');
 assert.equal(route({model:'carbon',goal:'形式化证明'}).thoughtLevel,'high');
 assert.equal(route({model:'neon',effort:'xhigh'}).thoughtLevel,'xhigh');
});
test('reject unsupported and ambiguous inputs before dispatch',()=>{
 for(const invalid of [{model:'9'},{model:'high'},{model:'bogus'},{model:'carbon',thoughtLevel:'xhigh'},
 {model:'gemini-pro-orchestrator',thoughtLevel:'high'},{thoughtLevel:'oops'},{effort:'low',thought_level:'high'}])assert.throws(()=>route(invalid));
});
test('catalog admits new model IDs and excludes retired ones',()=>{
 const next=inventory({'gemini-5-neon':all,'vendor-next':['medium']},'vendor-next');
 assert.equal(route({goal:'分析根因'},next).model,'gemini-5-neon');
 assert.equal(route({model:'vendor-next'},next).thoughtLevel,'medium');
 assert.throws(()=>route({model:'gemini-4-neon'},next));
 const fresh=inventory({'new-provider':['medium']},'new-provider');
 assert.equal(route({},fresh).model,'new-provider');
});
test('privileged routes and non-AGY roles retain their original policy',()=>{
 for(const opts of [{executionProfile:'coding_safe'},{role:'reviewer'},{requires:['filesystem_write']},{requires:['command']},{sessionContract:{}}]){
  assert.equal(route(opts),null); assert.throws(()=>route({...opts,model:'neon'}));
 }
 assert.equal(select(template,'codex',true,live),null);
});
