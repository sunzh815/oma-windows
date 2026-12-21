'use strict';
const assert=require('node:assert/strict');
const {test}=require('node:test');
const path=require('node:path');
const at=file=>require(path.resolve(__dirname,'..',file));
const {limits,watchProgress,progressFor,track}=at('src/agents/integrations/antigravity/progress-deadline');
const {select}=at('src/plan/codex-text-policy');
const {inventory}=at('src/mcp/codex-catalog');
function fake(budget=limits(90000,false)) {
  let time=0,armed=null,reason=null;
  const watch=watchProgress({budget,clock:()=>time,expire:r=>{reason=r;},
    schedule:(fn,ms)=>{armed={fn,at:time+ms};return 1;},clear:()=>{armed=null;}});
  function tick(ms){
    while(armed&&armed.at<=ms){time=armed.at;armed.fn();}
    time=ms;
    return reason;
  }
  function emit(ms,type='agent_message_chunk',text='a'){
    tick(ms);
    watch.progress({sessionUpdate:type,content:{type:'text',text}});
  }
  return {watch,tick,emit};
}
test('silent, empty and unrelated notifications cannot renew',()=>{
 const f=fake();
 for(const type of ['heartbeat','usage_update','tool_call','config_option_update'])f.emit(80000,type);
 f.emit(89000,'agent_message_chunk','   ');
 assert.equal(f.watch.snapshot().progressEvents,0);
 assert.equal(f.tick(90000),'FIRST_PROGRESS_TIMEOUT');
 f.emit(91000);assert.equal(f.watch.snapshot().progressEvents,0);
});
test('maintains initial window, extends on late activity, expires after silence',()=>{
 const f=fake();
 f.emit(1000);assert.equal(f.tick(89000),null);
 f.emit(89496,'agent_thought_chunk');
 assert.equal(f.watch.snapshot().extendedByMs,44496);
 assert.equal(f.tick(134495),null);
 assert.equal(f.tick(134496),'IDLE_TIMEOUT');
});
test('continuous progress cannot move the absolute cap or override operator budgets',()=>{
 for(const b of [limits(90000,false),limits(90000,true),limits(20000,false),limits(120000,true)]){
  const f=fake(b);
  for(let i=1000;i<b.hardMs;i+=9000)f.emit(i);
  assert.equal(f.tick(b.hardMs-1),null);
  assert.equal(f.tick(b.hardMs),'HARD_TIMEOUT');
 }
});
test('monitor shows metadata only and releases settled entries',()=>{
 const f=fake(),remove=track('r','t',f.watch.snapshot);
 f.emit(85000,'agent_thought_chunk','private');
 assert.equal(progressFor('r')[0].lastProgressMs,85000);
 assert.ok(!JSON.stringify(progressFor('r')).includes('private'));
 assert.deepEqual(progressFor('other'),[]);
 remove();f.watch.stop();
 assert.equal(f.tick(400000),null);assert.deepEqual(progressFor('r'),[]);
});
const model=(model,description,levels,more={})=>({model,description,supportedReasoningEfforts:levels.map(reasoningEffort=>({reasoningEffort})),...more});
const catalog=inventory([model('default','General',['low','medium','high'],{isDefault:true}),
 model('swift','Fast for easier tasks',['low','medium']),model('pro','Complex coding',['medium','high','ultra']),
 model('gone','Fast',['medium'],{hidden:true})]);
const task={role:'owner',goal:'提取编号',requires:['reasoning'],dependsOn:[]};
const route=(fields={},c=catalog)=>select({...task,...fields},true,c);
test('routes by advertised capabilities and accepts new models and effort levels',()=>{
 assert.equal(route().model,'swift');
 assert.equal(route({goal:'分析并发问题的根因'}).model,'pro');
 assert.equal(route({model:'pro',thoughtLevel:'ultra'}).thoughtLevel,'ultra');
 assert.equal(route({model:'pro'}).thoughtLevel,'medium');
 assert.equal(route({thoughtLevel:'high'}).thoughtLevel,'high');
 const next=inventory([model('future','',['futuredepth'],{defaultReasoningEffort:'futuredepth'})]);
 assert.equal(route({},next).thoughtLevel,'futuredepth');
 assert.equal(route({model:'future',thoughtLevel:'futuredepth'},next).model,'future');
 assert.throws(()=>route({model:'pro'},next),/MODEL_UNAVAILABLE/);
});
test('rejects impossible overrides, missing inventory and out of scope model changes',()=>{
 for(const fields of [{model:'gone'},{model:'swift',thoughtLevel:'high'},{effort:'low',thoughtLevel:'medium'},
   {model:'--other'},{model:'pro',workerContract:{}},{role:'reviewer',model:'pro'},{requires:['command'],model:'pro'}])
   assert.throws(()=>route(fields));
 assert.throws(()=>route({},{failure:'timeout'}),/CATALOG_UNAVAILABLE/);
 assert.equal(route({requires:['command']}),null);
});
test('explicit task overrides configured defaults and can opt into auto',()=>{
 const c={...catalog,configuredModel:'default',configuredEffort:'medium'};
 assert.equal(route({},c).modelSource,'environment');
 assert.equal(route({model:'pro'},c).model,'pro');
 assert.equal(route({model:'auto',thoughtLevel:'auto'},c).model,'swift');
});
test('per-task adapter isolates launch env while sharing supervision and cancellation',()=>{
 const {scopedAdapter}=at('src/agents/integrations/codex/selected-text');
 const base={env:{OMA_CODEX_MODEL:'before'},active:new Map()};
 const a=scopedAdapter(base,route(),()=>{}), b=scopedAdapter(base,route({model:'pro'}),()=>{});
 assert.equal(a.env.OMA_CODEX_MODEL,'swift');assert.equal(a.env.OMA_CODEX_REASONING_EFFORT,'low');
 assert.equal(b.env.OMA_CODEX_MODEL,'pro');assert.equal(base.env.OMA_CODEX_MODEL,'before');
 assert.equal(a.active,b.active);assert.equal(a.active,base.active);
});
