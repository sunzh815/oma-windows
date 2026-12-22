'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path'),fs=require('node:fs');
const {randomUUID}=require('node:crypto');
const folder=path.resolve(__dirname,'../work/diagnostics/oma-engineering-20261222/tests');
fs.mkdirSync(folder,{recursive:true});
const tmp=()=>fs.mkdtempSync(path.join(folder,'run-'));
const repo=require('../src/engineering/repository');
const {checkSet}=require('../src/engineering/run');
const {normalize,build}=require('../src/autonomy/planner');
const {createService}=require('../src/autonomy/service');
const {createMemory}=require('../src/mcp/project-memory');
const {library}=require('../src/engineering/skills');
const {metrics}=require('../src/engineering/metrics');
const profiles=require('../src/engineering/profiles');
const {material}=require('../src/engineering/context');
const {sha}=require('../src/autonomy/code');
const demo=require('../examples/engineering.json');
const available={remainingPercent:75,status:'available'};
const catalog=names=>({models:names.map(id=>({id,levels:['low','medium','high']}))});
const caps={agents:['codex','antigravity','deepseek_harness'].map(agentId=>({agentId,runtimeAvailable:true})),
 resourceUsage:{gemini:available,codex:available},codexTextRouting:catalog(['cx1','cx2']),agyTextRouting:catalog(['gemini-a','gemini-b'])};
const good=JSON.stringify({verdict:'PASS',checks:[1,2].map(index=>({index,pass:true,evidence:'matches requirement'}))});
function fixture(answer){
 const root=tmp(),memory=createMemory({dir:tmp()}),calls=[],runs=new Map();
 async function call(name,args){
   if(name==='oma_get_capabilities')return caps;
   const task=args.plan?.tasks[0];
   if(name==='oma_validate_plan'){
     const id=task.preferredAgent;
     const model=task.model==='auto'?(id==='codex'?'cx1':'gemini-a'):task.model;
     return {valid:true,resolvedAssignments:[{resolvedAgent:id,[id==='codex'?'codex':'agy']:{model,thoughtLevel:'medium',quotaState:'available'}}]};
   }
   if(name==='oma_run_plan'){
     calls.push(task);
     const runId=randomUUID(),output=answer(task,calls);
     runs.set(runId,output);return {runId,status:'SUCCEEDED',executionUsage:{input_tokens:21,output_tokens:33}};
   }
   if(name==='oma_get_task_result')return {output:runs.get(args.runId),status:'SUCCESS'};
   throw Error('unexpected tool');
 }
 const deps={client:'codex-ui',root,memory,call,poll:5},service=createService(deps);
 return {root,memory,service,calls,deps,run:spec=>service.call({action:'start',spec,wait:true})};
}
test('reject private paths, extra tools, duplicated output, circular or invalid names before checkout',()=>{
 for(const key of ['../src/x.js','src/../x.js','C:/src/x.js','src/a.cmd','src/.git/objects/key.js','src/credentials.js','src/NUL.js','lib/a:stream.js'])
   assert.throws(()=>repo.relative(key));
 for(const extra of [{project:'other'},{root:'d:/a'},{command:'node'},{integration:[]},
   {support:[demo.repository.changes[0].path]},{changes:[demo.repository.changes[0],demo.repository.changes[0]]}])
    assert.throws(()=>normalize({...demo,repository:{...demo.repository,...extra}}));
 assert.throws(()=>repo.edits('xx','{"edits":[{"find":"x","replace":"y"}]}'),/NON_UNIQUE/);
 assert.equal(repo.edits('const x=1;',JSON.stringify({edits:[{find:'x=1',replace:'x=2'}]})),'const x=2;');
});
test('multi-module QuickJS accepts a declared relative dependency, rejects host imports and an undeclared dependency',async()=>{
 const sources={'src/a.js':'exports.f=x=>require("./sub/b").plus(x)','src/sub/b.js':'exports.plus=x=>x+1'};
 const tests=[{path:'src/a.js',export:'f',args:[3],expected:4}];
 assert.ok((await checkSet(sources,tests)).passed);
 for(const key of ['node:fs','./absent','../../private']){
  const r=await checkSet({...sources,'src/a.js':'exports.f=()=>require("'+key+'")'},tests);
  assert.equal(r.passed,false);
 }
});
test('complete OMA repository checkout, independent changes, generated regression and verified integration bundle',async()=>{
 // Exercise both the historical checkout and a clone with the two fixes already integrated.
 const sources=demo.repository.changes.map(c=>repo.git(repo.location(),['show','HEAD:'+c.path]));
 const prior=[sources[0].includes('raw === ""'),sources[1].includes('.text.trim()')];
 const expected=prior.filter(Boolean).length;
 const h=fixture(t=>{
  if(t.goal.startsWith('独立验收'))return good;
  if(t.goal.startsWith('反方'))return JSON.stringify({tests:[]});
  const timeout=prior[0]?{find:'raw === ""',replace:'(typeof raw === "string" && !raw.trim())'}:
    {find:'raw.trim() === ""',replace:'!raw.trim()'};
  const progress=prior[1]?{find:'.text.trim()',replace:'.text.replace(/\\u200B/g,"").trim()'}:
    {find:'.text.replace(/\\u200b/g, \'\')',replace:'.text.replace(/\\u200B/g,"")'};
  return JSON.stringify({edits:[t.preferredAgent==='codex'?timeout:progress]});
 });
 const result=await h.run(demo);
 assert.equal(result.status,'SUCCEEDED',JSON.stringify(result.steps));assert.equal(result.calls,6);
 assert.equal(result.bundle.regressions,expected);assert.equal(result.bundle.tests,9);
 assert.equal(sha(fs.readFileSync(result.bundle.path)),result.bundle.sha256);
 assert.ok(result.bundle.files.some(f=>f.endsWith('.test.cjs')));
 const proof=JSON.parse(fs.readFileSync(result.bundle.proofFile));
 assert.equal(proof.evidence.filter(e=>!e.before.passed&&e.after.passed).length,expected);
 const report=await h.service.call({action:'report',jobId:result.jobId});
 assert.equal(report.metrics.calls,6);assert.equal(report.repository.head,result.bundle.baseCommit);
 const draft=await h.service.call({action:'proposeSkill',project:'oma',name:'验收规则',jobId:result.jobId,step:'progress_input'});
 assert.equal(draft.state,'pending');
});
test('role-based context keeps relevant excerpts, removes duplicates and limits structured size',()=>{
 const answer='irrelevant 0123456789. '.repeat(800)+' verification PASS quality evidence. ';
 const job={options:{contextBytes:1400},nodes:[{id:'a',output:answer},{id:'b',output:answer}],notes:[],skills:[]};
 const step={goal:'verification PASS quality',needs:['a','b']},x=material({job},step);
 assert.match(x.upstream[0].output,/PASS/);assert.equal(x.upstream[1].sameAs,'a');assert.ok(step.context.sentBytes<=1400);
 assert.ok(step.context.beforeBytes>step.context.sentBytes);
});
test('adaptive team calls a separate challenger and arbitrator and reworks a confirmed objection',async()=>{
 const transcript=['version one',JSON.stringify({verdict:'OBJECT',evidence:'edge',counterexample:'empty input'}),
   JSON.stringify({verdict:'UPHOLD',evidence:'missing validation'}),'version two',JSON.stringify({verdict:'CLEAR',evidence:'handled'})];
 const h=fixture(()=>transcript.shift());
 const r=await h.run({goal:'检查这个结论',challenge:'on',review:false,allowDeepSeek:false});
 assert.equal(r.status,'SUCCEEDED',r.error);assert.equal(r.calls,5);assert.equal(r.outputs[0].text,'version two');
 assert.equal(new Set(h.calls.slice(0,3).map(x=>x.model)).size,3);
 assert.match(h.calls[3].goal,/empty input/);
});
test('a disputed answer cannot exceed the call budget or be promoted without arbitration',async()=>{
 const h=fixture((t,a)=>a.length===1?'answer':JSON.stringify({verdict:'OBJECT',counterexample:'x',evidence:'y'}));
 const r=await h.run({goal:'sample',maxCalls:2,challenge:'on'});
 assert.equal(r.error,'DISPUTE_BUDGET');assert.equal(r.outputs.length,0);
});
test('identical candidates keep a tie without a needless judge call',async()=>{
 const h=fixture(()=> 'same');
 const r=await h.run({goal:'example',mode:'expert'});
 assert.equal(r.calls,2);assert.equal(r.status,'SUCCEEDED');assert.equal(r.steps.at(-1).comparison.identical,true);
});
test('workflow skills require a reviewed project job, explicit approval and version selection across clients',async()=>{
 const h=fixture(t=>t.goal.startsWith('独立验收')?good:'work');
 const a=await h.run({goal:'summarize',memory:{project:'oma'},review:true});
 const args={project:'oma',step:'answer',name:'review plan',jobId:a.jobId,instructions:'check the initial failure'};
 const propose=()=>h.service.call({...args,action:'proposeSkill'});
 const p=await propose();
 const use={goal:'try it',memory:{project:'oma'},skills:[p.id]};
 await assert.rejects(h.run(use),/SKILL_NOT_APPROVED/);
 await h.service.call({action:'approveSkill',project:'oma',skillId:p.id});
 const other=createService({...h.deps,client:'oma-control-center'});
 const next=await other.call({action:'start',spec:use,wait:true});
 assert.equal(next.status,'SUCCEEDED');assert.match(h.calls.at(-1).goal,/check the initial failure/);
 const p2=await propose();assert.equal(p2.version,2);
 await h.service.call({action:'approveSkill',project:'oma',skillId:p2.id});
 await assert.rejects(h.run(use),/SKILL_NOT_APPROVED/);
 await h.service.call({action:'retireSkill',project:'oma',skillId:p2.id});
 assert.throws(()=>library(h.root).selected([p2.id]));
 await assert.rejects(other.call({action:'skills',project:'private'}),/PROJECT_NOT_ENABLED/);
});
test('public data refresh handles independent failures, confidence limits, exact mapping and no effort interpolation',async()=>{
 let offline=false;
 const p=profiles.create(tmp(),async kind=>{
   if(offline)throw Error('unavailable');
   if(kind==='eci')return 'Model,Organization,eci,eci_ci_low,eci_ci_high,Extra\nGPT-6.1 Terra,OpenAI,167,165,169,"two, columns"';
   return JSON.stringify({openai:{models:{'gpt-6.1-terra':{id:'gpt-6.1-terra',cost:{input:1,output:5},limit:{context:1000}}}}});
 });
 await p.refresh();const x=p.profile('gpt-6.1-terra');
 assert.equal(x.eci.effort,'model-level');assert.equal(x.eci.score,167);assert.equal(x.catalog.context,1000);
 assert.deepEqual(p.profile('gpt-6.1-terra-high'),{});
 offline=true;await p.refresh(true);
 assert.equal(p.status().eci.error,'REFRESH_FAILED');assert.equal(p.profile('gpt-6.1-terra').eci.score,167);
});
test('cost reports count only known usage with contemporaneous public prices',()=>{
 const c={agent:'codex',model:'x',status:'SUCCEEDED',rateCard:{input:1,output:5}};
 const m=metrics([{nodes:[],calls:[{...c,usage:{input_tokens:1000000,output_tokens:1000000}},{...c,usage:{input_tokens:0,output_tokens:0}}]}]);
 assert.equal(m.partialListPriceUsd,6);assert.equal(m.unpricedCalls,1);assert.equal(m.billedUsd,null);
});
test('solo JS fixes preserve failure-to-pass examples and omit tests that already passed',async()=>{
 const h=fixture(t=>t.goal.startsWith('独立验收')?JSON.stringify({verdict:'PASS',checks:[1,2,3].map(index=>({index,evidence:'ok',pass:true}))}):'module.exports=x=>Math.abs(x)');
 const r=await h.run({goal:'absolute value',code:{file:'abs.js',base:'module.exports=x=>x',tests:[{args:[-1],expected:1},{args:[1],expected:1}]}});
 assert.equal(r.status,'SUCCEEDED');const art=r.outputs[0].artifact;
 assert.equal(art.regressionCount,1);assert.equal(JSON.parse(fs.readFileSync(art.regressionFile)).tests[0].args[0],-1);
});
test('catalog observations keep the last successful list and distinguish reasoning changes from removed models',()=>{
 const dir=tmp(),v=profiles.inventory;
 const first=v(dir,{codex:catalog(['cx1','cx2'])});
 assert.equal(first.codex.missing.length,0);
 assert.deepEqual(v(dir,{codex:{models:[],failure:'UNAVAILABLE'}}),first);
 const q=catalog(['cx1','cx3']);q.models[0].levels.push('xhigh');
 const next=v(dir,{codex:q}).codex;
 assert.deepEqual(next.missing,['cx2']);assert.deepEqual(next.added,['cx3']);assert.deepEqual(next.levelChanges,['cx1']);
});
test('checkout audit parses sources without running user scripts',()=>{
 const audit=require('../src/engineering/audit').audit;
 const r=audit({'a.js':'throw Error("not invoked");','b.cjs':'function broken() {','c.json':'[true]','d.json':'!!'});
 assert.deepEqual(r.issues,['b.cjs','d.json']);assert.equal(r.counts.javascript,2);assert.equal(r.counts.json,2);
});
test('new function correction saves reproduced examples even with no supplied base',async()=>{
 const h=fixture((t,c)=>t.goal.startsWith('独立验收')?JSON.stringify({verdict:'PASS',checks:[1,2,3].map(index=>({index,evidence:'ok',pass:true}))}):
   c.length===1?'module.exports=x=>x':'module.exports=x=>x+1');
 const r=await h.run({goal:'increment',mode:'fast',code:{file:'inc.js',tests:[{args:[2],expected:3}]}});
 assert.equal(r.status,'SUCCEEDED');const proof=JSON.parse(fs.readFileSync(r.outputs[0].artifact.regressionFile));
 assert.equal(proof.proofs[0].baseline,'rejected-draft');assert.equal(proof.proofs[0].after.passed,true);
});
test('stale or pending skills cannot release unrelated notes or request more permissions',async()=>{
 const h=fixture(()=> 'ordinary');
 const a=await h.run({goal:'draft',memory:{project:'oma'}});
 await assert.rejects(h.service.call({action:'proposeSkill',project:'oma',jobId:a.jobId,step:'answer',name:'candidate'}),/VERIFIED_STEP_REQUIRED/);
 await assert.rejects(h.run({goal:'something',skills:['a'.repeat(20)]}),/INVALID_SKILLS/);
});
test('local project checks never accept an arbitrary command or a non-OMA repository',async()=>{
 const h=fixture(()=> 'unreachable');
 for(const extra of [{project:'unregistered'},{project:'oma',preBuild:'echo test'}])
   await assert.rejects(h.run({...demo,repository:{...demo.repository,...extra}}));
 assert.equal(h.calls.length,0);
});
