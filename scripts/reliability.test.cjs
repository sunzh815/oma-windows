'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path');
const {randomUUID}=require('node:crypto');
const {createService}=require('../src/autonomy/service');
const {read,write,directory,lock}=require('../src/autonomy/files');

const {createMemory}=require('../src/mcp/project-memory');



const {sleep}=require('../src/autonomy/dispatch');
const code=require('../src/autonomy/code');
const base=directory(path.resolve(__dirname,'../work/diagnostics/oma-reliability-20261222/tests'));
const tmp=()=>fs.mkdtempSync(path.join(base,'case-'));
const available={remainingPercent:81,status:'available'};
const catalog=names=>({models:names.map(id=>({id,levels:['low','medium','high']}))});
const caps={agents:['codex','antigravity','deepseek_harness'].map(agentId=>({agentId,runtimeAvailable:true})),
 resourceUsage:{gemini:available,codex:available},codexTextRouting:catalog(['cx1','cx2']),agyTextRouting:catalog(['gemini-a','gemini-b'])};
const spec={goal:'整理要点',mode:'fast',parallel:1};
const tests=[{args:[2],expected:3},{args:[-1],expected:0}];
const implementation={file:'increment.js',tests};
const passing=n=>JSON.stringify({verdict:'PASS',checks:Array.from({length:n},(_,i)=>({index:i+1,pass:true,evidence:'matches the criterion'}))});
function fixture(handler,options={}){
 const root=tmp(),memory=createMemory({dir:tmp()}),calls=[],runs=new Map();
 async function call(name,args){
   if(name==='oma_get_capabilities')return options.caps||caps;
   const task=args.plan?.tasks[0];
   if(name==='oma_validate_plan'){
     const id=task.preferredAgent;
     const model=task.model==='auto'?(id==='codex'?'cx1':'gemini-a'):task.model;
     const route=id==='deepseek_harness'?{}:{[id==='codex'?'codex':'agy']:{model,thoughtLevel:task.thoughtLevel==='auto'?'medium':task.thoughtLevel,quotaState:'available'}};
     return {valid:true,resolvedAssignments:[{resolvedAgent:id,...route}]};
   }
   if(name==='oma_run_plan'){
     calls.push(task);
     const runId=randomUUID(),ans=await handler?.(task,calls);
     const entry={runId,status:'SUCCEEDED',output:'ok',...(typeof ans==='string'?{output:ans}:ans)};
     runs.set(runId,entry);return entry;
   }
   const entry=runs.get(args.runId);
   if(name==='oma_cancel_run'){entry.status='CANCELLED';return {};}
   if(name==='oma_get_run')return entry;
   if(name==='oma_get_task_result')return {output:entry.output,status:'SUCCESS'};
   throw Error('unexpected tool');
 }
 const deps={client:'codex-ui',root,memory,call,poll:10,...options};
 const service=createService(deps);
 return {calls,runs,root,memory,service,deps,request:(action,jobId,extra={})=>service.call({action,jobId,...extra}),
   run:(o,wait=true)=>service.call({action:'start',spec:o,wait})};
}
async function until(fn){for(let i=0;i<250;i++){const r=await fn();if(r)return r;await sleep(20);}assert.fail('condition did not settle');}

test('lost result read is reconciled by run id rather than an extra dispatch',async()=>{
 const h=fixture(()=> 'stored'),original=h.deps.call;
 let first=true;
 h.deps.call=async(n,a)=>{
   if(n==='oma_get_task_result'&&first){first=false;throw Error('temporary failure');}
   return original(n,a);
 };
 const a=await h.run({...spec,maxCalls:1});
 assert.equal(a.error,'RUN_UNCONFIRMED');
 const b=await h.request('resume',a.jobId,{wait:true});
 assert.equal(b.status,'SUCCEEDED');assert.equal(b.outputs[0].text,'stored');assert.equal(h.calls.length,1);
});
const cases=require('../src/engineering/cases');
const {penalties}=require('../src/engineering/evaluate');
const {occupied}=require('../src/autonomy/coordination');

const double='src/oma-validation-double.js';
const demo={goal:'Double integers',allowDeepSeek:false,maxCalls:8,repository:{project:'oma',
  changes:[{id:'double',path:double,create:true,goal:'Double every integer',tests:[{args:[2],expected:4}]}],
  integration:[{path:double,args:[3],expected:6}]}};
function challenged(fix){
 let draft=0,checks=0,proposals=0;
 return fixture(t=>{
   if(t.goal.startsWith('反方'))return JSON.stringify({tests:[proposals++?{args:[4],expected:8}:{args:[-1],expected:-2}]});
   if(t.goal.startsWith('独立验收')){
     if(checks++)return passing(2);
     return JSON.stringify({verdict:'NEEDS_FIX',checks:[{index:1,pass:false,evidence:'negative input'},{index:2,pass:true,evidence:'local'}]});
   }
   const replace=draft++?fix:'module.exports=n=>2*Math.max(n,0)';
   return JSON.stringify({edits:[{find:'',replace}]});
 });
}
test('confirmed negative test blocks the previous false pass even if a second review would accept',async()=>{
 const h=challenged('module.exports=n=>2*Math.abs(n)'),r=await h.run(demo);
 assert.equal(r.error,'REPAIR_LIMIT',JSON.stringify(r.steps));assert.equal(r.bundle,undefined);
 assert.equal(r.calls,4);
 const report=await h.request('report',r.jobId);
 assert.equal(report.steps[0].casebook[0].status,'required');
 assert.equal(report.steps[0].testEvidence.results[1].passed,false);
});
test('correct repair carries the old failing example and the next round into the final Git proof',async()=>{
 const h=challenged('module.exports=n=>2*n'),r=await h.run(demo);
 assert.equal(r.status,'SUCCEEDED',JSON.stringify(r.steps));
 const proof=read(r.bundle.proofFile);
 assert.equal(proof.casebook.length,2);
 assert.ok(proof.evidence.some(e=>e.test.args[0]===-1&&e.after.passed));
 assert.ok(proof.evidence.some(e=>e.test.args[0]===4&&e.after.passed));
 assert.equal(proof.evidence.length,4);
});
test('counterexample cannot disappear under a bare PASS or duplicate dismissal',()=>{
 const s={},c={args:[-1],expected:-2};cases.add(s,c,false);
 const id=cases.pending(s)[0].id,review={verdict:'PASS'};
 assert.throws(()=>cases.resolve(s,{},review),/UNRESOLVED/);
 const choice={id,action:'DISMISS',reason:'outside the domain'};
 assert.throws(()=>cases.resolve(s,{decisions:[choice,choice]},review),/INVALID/);
 cases.resolve(s,{decisions:[choice]},review);
 assert.equal(cases.book(s)[0].reason,choice.reason);assert.equal(cases.required(s).length,0);
});
test('rollback never certifies an old draft against findings it has not run',()=>{
 const old=[{id:'d',kind:'module',status:'DONE'},{kind:'integration',status:'DONE',repositoryBundle:{}}];
 const now=structuredClone(old);
 cases.add(now[0],{args:[-4],expected:-8},true);cases.restore(old,now);
 assert.equal(old[0].status,'PENDING');assert.equal(old[1].status,'PENDING');
 assert.equal(old[1].repositoryBundle,undefined);assert.equal(cases.required(old[0]).length,1);
});
test('after confirmed timeout a soft assignment transfers completed upstream output and budget',async()=>{
 const h=fixture((t,all)=>all.length===1?'source result':t.preferredAgent==='antigravity'?{status:'FAILED',error:{code:'TIMEOUT'}}:'done');
 const r=await h.run({...spec,allowDeepSeek:false,handoff:true,steps:[{id:'first',goal:'first'},{id:'next',needs:['first'],agent:'antigravity',goal:'finish'}]});
 assert.equal(r.status,'SUCCEEDED');assert.equal(r.calls,3);assert.equal(h.calls.at(-1).preferredAgent,'codex');
 assert.match(h.calls.at(-1).goal,/source result/);assert.match(h.calls.at(-1).goal,/TIMEOUT/);
 const report=await h.request('report',r.jobId);
 assert.deepEqual(report.steps[1].handoffs[0].completed,['first']);assert.equal(report.metrics.takeovers,1);
});
test('fixed model and explicit effort stay binding even with handoff enabled',async()=>{
 for(const opt of [{model:'gemini-a'},{thoughtLevel:'high'}]){
  const h=fixture(()=>({status:'FAILED',error:{code:'TIMEOUT'}}));
  const r=await h.run({...spec,handoff:true,steps:[{id:'fixed',goal:'x',agent:'antigravity',...opt}]});
  assert.equal(r.calls,1);assert.equal(r.error,'TIMEOUT');
  for(const [k,v] of Object.entries(opt))assert.equal(h.calls[0][k],v);
 }
});
test('a disconnected launcher without a receipt cannot trigger a duplicate charge',async()=>{
 const h=fixture(()=>{throw Error('network lost');});const r=await h.run(spec);
 assert.equal(r.error,'DISPATCH_UNCONFIRMED');assert.equal(r.calls,1);
 const b=await h.request('resume',r.jobId,{wait:true});assert.equal(b.error,'DISPATCH_UNCONFIRMED');
 assert.equal(h.calls.length,1);
});
test('recovered owner attaches to outstanding run even if no new calls remain',async()=>{
 const h=fixture(()=> 'retained',{launch:()=>{}});
 const a=await h.run({...spec,unattended:true,maxCalls:1});
 const first=await h.service.worker(a.jobId);
 assert.equal(first.status,'SUCCEEDED');
 const file=path.join(h.root,a.jobId,'state.json'),j=read(file),n=j.nodes[0],attempt=j.calls[0];
 delete n.output;delete n.owner;delete n.resolvedModel;
 j.status='RUNNING';n.status='RUNNING';attempt.status='RUNNING';delete attempt.terminal;
 write(file,j);
 const run=h.runs.get(attempt.runId);run.status='RUNNING';
 const original=h.deps.call;
 let seen=0;h.deps.call=async(name,args)=>{if(name==='oma_get_run'&&seen++>0)run.status='SUCCEEDED';return original(name,args);};
 const b=await h.service.worker(a.jobId);
 assert.equal(b.status,'SUCCEEDED',b.error);assert.equal(h.calls.length,1);assert.equal(b.outputs[0].text,'retained');
 assert.ok(read(file).events.some(e=>e.kind==='reattached'));
});
test('two workflow clients share the same provider slot and release it on completion',async()=>{
 let live=0,peak=0;
 const h=fixture(async()=>{peak=Math.max(peak,++live);await sleep(120);live--;return 'ok';});
 const second=createService({...h.deps,client:'oma-control-center'});
 const fixed={...spec,steps:[{id:'one',goal:'x',agent:'codex'}]};
 const both=await Promise.all([h.run(fixed),second.call({action:'start',wait:true,spec:fixed})]);
 assert.ok(both.every(r=>r.status==='SUCCEEDED'));assert.equal(peak,1);assert.equal(occupied(h.root).codex,false);
 assert.ok(both.some(r=>read(path.join(h.root,r.jobId,'state.json')).events.some(e=>e.kind==='slot_wait')));
});
test('second owner attempt cannot consume the last independent review slot',async()=>{
 const h=fixture(()=>({status:'FAILED',error:{code:'TIMEOUT'}}));
 const a=await h.run({...spec,maxCalls:2,review:true});
 assert.equal(a.error,'REVIEW_BUDGET_RESERVED');assert.equal(a.calls,1);
});
test('single peer question returns to requester and cannot recursively delegate',async()=>{
 const h=fixture((t,all)=>all.length===1?'{"omaQuestion":"is x stable?"}':all.length===2?'yes, until reset':'final answer');
 const a=await h.run({...spec,consult:true,allowDeepSeek:false});
 assert.equal(a.status,'SUCCEEDED',a.error);assert.equal(a.calls,3);
 assert.notEqual(h.calls[0].preferredAgent,h.calls[1].preferredAgent);
 assert.equal(h.calls[0].preferredAgent,h.calls[2].preferredAgent);assert.match(h.calls[2].goal,/until reset/);
 const h2=fixture(()=> '{"omaQuestion":"again"}');assert.equal((await h2.run({...spec,consult:true})).error,'CONSULT_LIMIT');
 const h3=fixture(()=> '{"omaQuestion":"again"}');assert.equal((await h3.run({...spec,consult:true,maxCalls:2})).calls,1);
});
test('project inspection is read only and narrowly scoped to OMA',async()=>{
 const h=fixture();
 await assert.rejects(h.service.call({action:'locate',project:'other',spec:{goal:'timeout'}}),/PROJECT_NOT_ENABLED/);
 await assert.rejects(h.service.call({action:'locate',project:'oma',spec:{goal:'x',root:'a'}}),/BAD_OPTIONS/);
 const r=await h.service.call({action:'locate',project:'oma',spec:{goal:'progress deadline'}});
 assert.ok(r.candidates.some(c=>c.path.endsWith('progress-deadline.js')));assert.equal(h.calls.length,0);
 const v=await h.service.call({action:'versions',project:'oma'});assert.equal(v.baseCommit,r.baseCommit);assert.equal(v.digest.length,64);
});
test('compare identical tasks by replaying a hidden test and refuse unrelated clients',async()=>{
 const h=fixture((t,c)=>t.goal.startsWith('独立验收')?passing(3):c.length===1?'module.exports=x=>x===2?3:0':'module.exports=x=>x+1');
 const opts={...spec,code:implementation,memory:{project:'oma'}},a=await h.run(opts),b=await h.run(opts);
 const compare={action:'compareRuns',project:'oma',spec:{jobIds:[a.jobId,b.jobId],holdout:[{args:[5],expected:6}]}};
 const report=await h.service.call(compare);
 assert.equal(report.verifiedResults,1);assert.equal(report.results[0].verified,false);
 assert.equal(report.results[1].verified,true);
 assert.equal((await h.service.call({action:'lessons',project:'oma'})).completed,2);
 await assert.rejects(createService({...h.deps,client:'other'}).call(compare),/COMPARISON_SCOPE/);
 await assert.rejects(h.service.call({...compare,spec:{...compare.spec,holdout:tests}}),/NOT_HIDDEN/);
 const c=await h.run({...opts,goal:'different'});await assert.rejects(h.service.call({...compare,spec:{jobIds:[b.jobId,c.jobId]}}),/DIFFERENT_TASKS/);
});
test('transient reliability only changes after repeated same-kind incidents and recovers',()=>{
 const bad={status:'FAILED',intent:{kind:'writing'},calls:[{agent:'codex',purpose:'work',status:'FAILED',error:'TIMEOUT'}]};
 const sample=Array(5).fill(bad);
 assert.deepEqual(penalties(sample.slice(1),'writing'),{});assert.equal(penalties(sample,'writing').codex.penalty,2);
 assert.deepEqual(penalties(sample,'engineering'),{});
 const good={...bad,status:'SUCCEEDED',calls:[{agent:'codex',purpose:'work',status:'SUCCEEDED'}]};
 assert.deepEqual(penalties([...Array(12).fill(good),...sample],'writing'),{});
});
