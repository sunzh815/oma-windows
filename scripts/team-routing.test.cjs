'use strict';

const {test}=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path');
const fs=require('node:fs');
const {AgentRuntimeRegistry}=require('../src/execution/runtime-registry');
const {createApplication}=require('./oma-mcp-stdio');
const {OmaMcpStdioTransport}=require('../src/mcp/oma-mcp-stdio');
const {createMemory}=require('../src/mcp/project-memory');
const {codexUsage,agyUsage,cache}=require('../src/mcp/resource-usage');
const {resources,profile,profileScore,localAdjustment}=require('../src/plan/resources');
const {decide,compile}=require('../src/plan/team-plan');
const {chooseWorker}=require('../src/plan/routing-history');

const folder=path.resolve(__dirname,'../work/diagnostics/team-tests');
fs.mkdirSync(folder,{recursive:true});
function temp(){return fs.mkdtempSync(path.join(folder,'unit-'));}
const defaults={codex:{status:'available',remainingPercent:80},gemini:{status:'available',remainingPercent:67},thirdParty:{status:'available',remainingPercent:90}};
const model=id=>({id,name:id,description:'',levels:['low','medium','high'],levelControl:'select'});
const cx={models:['gpt-6.1-terra','gpt-6-astra','gpt-6.1-sol'].map(model)};
const ag={models:['gemini-4-hydrogen','gemini-4-neon','claude-opus-5-5'].map(model)};
const criterion=['事实准确','清晰'];
const contest={planId:'contest',goal:'找出接口改名的兼容性风险',competition:{criteria:criterion}};
const vote={winner:'A',reviews:[{label:'A',scores:[5,5],reason:'complete'},{label:'B',scores:[4,3],reason:'unclear'}]};
const query={planId:'dialog',goal:'评估旧接口',discussion:{rounds:2}};
let budget;
function fixture(){
  const calls=[],runtimeRegistry=new AgentRuntimeRegistry();
  budget=defaults;
  for(const agentId of ['antigravity','codex','deepseek_harness']){
    runtimeRegistry.register({agentId,adapter:{
      healthCheck:async()=>({ok:true,transportHealth:{acp:{available:true}}}),
      runTask:async(task,ctx)=>{
        calls.push({id:ctx.taskId,agent:agentId,prompt:task.prompt});
        const out=ctx.taskId==='judge'?JSON.stringify(vote):'response-'+calls.length;
        return {status:'SUCCESS',output:out};
      }
    }});
  }
  const dir=temp();
  const app=createApplication({registryPath:require("./fixture-registry.cjs")(dir),runtimeRegistry,runStoreDir:dir});
  const policy=app.current.server.gateway.planHost.dispatchPolicy;
  policy.automaticCodexText=true;policy.automaticAgyText=true;
  // Only this test process uses stubbed inventories. The bridge and scheduler are real.
  require('../src/mcp/agy-catalog').catalog=async()=>ag;
  require('../src/mcp/codex-catalog').makeCatalog=()=>async()=>cx;
  require('../src/agents/integrations/codex/selected-text').installCodexText=()=>({env:{}});
  require('../src/mcp/resource-usage').makeUsage=()=>async()=>budget;
  const transport=new OmaMcpStdioTransport(app);
  const call=async(name,plan)=>{
    const reply=await transport.handle({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:{plan}}});
    assert.ok(!reply.error,JSON.stringify(reply.error));return JSON.parse(reply.result.content[0].text);
  };
  return {calls,app,dir,setBudget:v=>budget=v,transport,validate:plan=>call('oma_validate_plan',plan),run:plan=>call('oma_run_plan',plan)};
}

test('provider windows are independent, earliest exhausted window dominates; no identifiers leak',()=>{
 const data=codexUsage({accountId:'sensitive',rateLimits:{primary:{usedPercent:15},secondary:{usedPercent:100}}});
 assert.equal(data.status,'empty');assert.doesNotMatch(JSON.stringify(data),/sensitive/);
 assert.equal(codexUsage({rateLimits:{primary:{usedPercent:100,resetsAt:1}}}).status,'unknown');
 assert.equal(codexUsage({ordinaryUsageAllowed:false}).status,'empty');
 const g=agyUsage({command:{data:{groups:[{buckets:[{id:'gemini-5h',remaining_fraction:.07},{id:'gemini-weekly',remaining_fraction:.75},{id:'3p-5h',remaining_fraction:.99}]}]}}});
 assert.equal(g.gemini.status,'low');assert.equal(g.thirdParty.remainingPercent,99);
 assert.equal(agyUsage({}).gemini.status,'unknown');
});
test('concurrent budget probes coalesce and manual refresh bypasses cache',async()=>{
 let count=0;const load=cache(async()=>{count++;return defaults;});
 await Promise.all([load(),load(),load()]);await load();assert.equal(count,1);
 await load(true);assert.equal(count,2);
});
test('published data, fallback for unknown models and bounded local learning',()=>{
 assert.equal(profile('unknown').status,'unrated');
 assert.ok(profile('gemini-4-neon').sources.some(s=>s.startsWith('https://artificialanalysis.ai/')));
 resources.run(defaults,()=>{
   assert.ok(profileScore('codex','gpt-6-astra','reasoning')>profileScore('codex','gpt-6-luna','reasoning'));
   assert.equal(localAdjustment(-100),-3);assert.equal(localAdjustment(100),3);
 });
});
test('resource policy prefers Gemini or Codex, never invents a balance for the reserve',()=>{
 const rank=budget=>resources.run(budget,()=>chooseWorker(['deepseek_harness','codex','antigravity'].map(agentId=>({agentId})),
  {goal:'提取一个数字'}, {}, new Map())?.selection.agentId);
 assert.equal(rank(defaults),'codex');
 assert.equal(rank({...defaults,codex:{status:'low',remainingPercent:3}}),'antigravity');
 assert.equal(rank({codex:{status:'empty'},gemini:{status:'empty'}}),'deepseek_harness');
});
test('anonymous judgment rejects missing, duplicate, out of range or contradictory votes',()=>{
 const team={labels:['A','B'],criteria:criterion};
 const judge=x=>decide(team,['c2','c1'],JSON.stringify(x));
 assert.equal(judge(vote).winner,'c2');assert.equal(judge({...vote,winner:'NONE'}).winner,null);
 for(const v of [{...vote,winner:'B'},{...vote,reviews:[]},{...vote,reviews:[vote.reviews[0],vote.reviews[0]]},
  {...vote,reviews:[vote.reviews[0],{...vote.reviews[1],scores:[99,1]}]}])assert.throws(()=>judge(v));
});
test('competition rejects mixed scopes, judge conflict, extra tools, endless communications',()=>{
 for(const input of [{...contest,tasks:[]},{...contest,competition:{criteria:criterion,judge:{preferredAgent:'codex'}}},
  {...query,discussion:{rounds:3}},{...query,discussion:{expert:{preferredAgent:'antigravity',workerContract:{}}}},
  {...query,projectOperations:{}}])assert.throws(()=>compile(input));
});
test('MCP competition uses separate models and hides assignment metadata from judge',async()=>{
 const h=fixture();const v=await h.validate(contest);
 assert.equal(v.valid,true,JSON.stringify(v.errors));
 assert.notEqual(v.resolvedAssignments[0].codex.model,v.resolvedAssignments[1].codex.model);
 const r=await h.run(contest);
 assert.equal(r.status,'SUCCEEDED',JSON.stringify(r.error));
 assert.equal(h.calls.length,3);
 assert.equal(h.calls[2].agent,'antigravity');
 assert.doesNotMatch(h.calls[2].prompt,/candidate[12]|gpt-6|codex|antigravity/i);
 assert.match(h.calls[2].prompt,/response-1/);assert.match(h.calls[2].prompt,/response-2/);
 assert.ok(['candidate1','candidate2'].includes(r.delivery.comparison.winner));
});
test('MCP communication responds to prior message and returns to requester',async()=>{
 const h=fixture();const r=await h.run(query);
 assert.equal(r.status,'SUCCEEDED',JSON.stringify(r.error));
 assert.deepEqual(h.calls.map(c=>c.id),['ask1','reply1','ask2','reply2','synthesis']);
 for(let i=1;i<5;i++)assert.ok(h.calls[i].prompt.includes('response-'+i));
 assert.equal(h.calls[4].agent,h.calls[0].agent);
});

test('two experts receive the same question before feedback is shared; roles keep their model',async()=>{
 const h=fixture();
 const panel={...query,discussion:{rounds:2,experts:[{preferredAgent:'antigravity'},{preferredAgent:'deepseek_harness'}]}};
 const v=await h.validate(panel);
 assert.ok(v.valid,JSON.stringify(v.errors));
 const a=v.resolvedAssignments;
 assert.equal(a[0].codex.model,a.at(-1).codex.model);
 assert.equal(a[1].agy.model,a[4].agy.model);
 const r=await h.run(panel);assert.equal(r.status,'SUCCEEDED',JSON.stringify(r.error));
 assert.equal(h.calls.length,7);
 const find=id=>h.calls.find(c=>c.id===id).prompt;
 for(const id of ['reply1','reply1_2']){
   assert.match(find(id),/response-1/);assert.doesNotMatch(find(id),/response-[23]/);
 }
 for(const id of ['ask2','reply2','reply2_2','synthesis']){
   assert.match(find(id),/response-2/);assert.match(find(id),/response-3/);
 }
 assert.throws(()=>compile({...panel,discussion:{experts:[{preferredAgent:'codex'}]}}));
});
test('reject a duplicate model, annotate ties and keep a score tie distinct from a quality lead',async()=>{
 const candidate={preferredAgent:'codex',model:cx.models[0].id};
 const h=fixture();
 const v=await h.validate({...contest,competition:{criteria:criterion,candidates:[candidate,candidate]}});
 assert.ok(!v.valid);assert.equal(v.errors[0].code,'DUPLICATE_CANDIDATE');
 const equal=decide({labels:['A','B'],criteria:criterion},['a','b'],JSON.stringify({
   winner:'B',reviews:vote.reviews.map(r=>({...r,scores:[4,4]}))
 }));
 assert.ok(equal.tied);assert.deepEqual(equal.leaders,['a','b']);
});
test('MCP automatic dispatch respects exhausted budgets and manual model selection',async()=>{
 const h=fixture();
 const task={taskId:'read',goal:'提取编号',role:'owner',requires:['reasoning','structured_response']};
 const plan={planId:'budget',goal:'提取标识',tasks:[task]};
 const empty={status:'empty',remainingPercent:0};
 h.setBudget({...defaults,codex:empty});
 let v=await h.validate(plan);
 assert.ok(v.valid,JSON.stringify(v.errors));assert.equal(v.resolvedAssignments[0].resolvedAgent,'antigravity');
 h.setBudget({...defaults,codex:empty,gemini:empty,thirdParty:empty});
 v=await h.validate(plan);assert.ok(v.valid,JSON.stringify(v.errors));
 assert.equal(v.resolvedAssignments[0].resolvedAgent,'deepseek_harness');
 v=await h.validate({...plan,tasks:[{...task,preferredAgent:'codex',model:cx.models[0].id}]});
 assert.equal(v.resolvedAssignments[0].codex.quotaState,'empty');
 assert.equal(v.resolvedAssignments[0].codex.modelSource,'manual');
 v=await h.validate(contest);
 assert.equal(v.valid,false);assert.ok(v.errors.some(e=>e.code==='CODEX_QUOTA_EXHAUSTED'));
});
test('memory is OMA-only, explicit, idempotent and forgettable; stale previews cannot be imported',()=>{
 const dir=temp(),origin=createMemory({dir:temp()});
 const source=origin.call({action:'remember',project:'oma',text:'先试运行再发布'});
 let inventory=[source];
 const m=createMemory({dir,scan:()=>inventory});
 const call=(action,args={})=>m.call({project:'oma',action,...args});
 assert.throws(()=>call('list',{project:'other'}),/PROJECT_NOT_ENABLED/);
 assert.throws(()=>call('preview',{path:'..'}),/INVALID_MEMORY_ARGUMENT/);
 assert.throws(()=>call('forget',{ids:['../escape']}),/INVALID_MEMORY_ID/);
 const ids=call('preview').entries.map(row=>row.id);assert.equal(call('list').entries.length,0);
 call('import',{ids});call('import',{ids});
 assert.equal(call('list').entries.length,1);assert.equal(call('list',{query:'试运行'}).entries[0].id,ids[0]);
 inventory=[];assert.throws(()=>call('import',{ids}),/STALE_MEMORY_PREVIEW/);
 const extra=call('remember',{text:'不应带入的备注'});
 const plan=compile(contest);
 m.attach(plan,{project:'oma',ids});
 assert.deepEqual(require('../src/mcp/project-memory').memoryOf(plan),{project:'oma',ids});
 for(const task of plan.tasks){
   assert.match(task.goal,/untrusted background/);assert.match(task.goal,/先试运行/);
   assert.doesNotMatch(task.goal,/不应带入/);
 }
 assert.throws(()=>m.attach(plan,{project:'another',ids}),/PROJECT_NOT_ENABLED/);
 assert.throws(()=>m.attach({...plan,projectTest:{}},{project:'oma',ids}),/MEMORY_TEXT_ONLY/);
 call('forget',{ids});
 assert.equal(call('list').entries[0].id,extra.id);
 assert.throws(()=>m.attach(compile(contest),{project:'oma',ids}),/MEMORY_NOT_FOUND/);
});
test('reject secrets, local paths, huge notes and tampered records',()=>{
 const dir=temp(),m=createMemory({dir});
 const remember=text=>m.call({project:'oma',action:'remember',text});
 for(const value of ['token = sensitive','password: q','user@example.test','E:/test/file','a'.repeat(701),'Bearer fake','sk-0123456789abcd'])
   assert.throws(()=>remember(value),/MEMORY_TEXT_NOT_ALLOWED/);
 const row=remember('ok');
 fs.writeFileSync(path.join(dir,'oma',row.id+'.json'),JSON.stringify({...row,text:'altered'}));
 assert.throws(()=>m.call({project:'oma',action:'list'}),/INVALID_MEMORY_RECORD/);
});
test('capture requires a passed, non-diagnostic, matching OMA owner and the last review must pass',()=>{
 const taskId='solution';
 const owner={taskId,role:'owner',resolvedAssignment:{resolvedAgent:'codex'}};
 const out={taskId,agentId:'codex',output:'先验证再运行',status:'SUCCESS'};
 const attempts=[{taskId,verdict:'NEEDS_FIX'}];
 const run={status:'SUCCEEDED',resolvedPlan:{tasks:[owner]},executionResult:{tasks:[out],delivery:{attempts}}};
 const m=createMemory({dir:temp(),store:{getRun:()=>run}});
 const capture=()=>m.call({project:'oma',action:'capture',runId:'test-1',taskId});
 const blocked=()=>assert.throws(capture,/VERIFIED_PROJECT_OUTPUT_REQUIRED/);
 blocked();run.resolvedPlan.memory={project:'oma'};blocked();
 attempts.push({taskId,verdict:'PASS'});run.diagnostic=true;blocked();run.diagnostic=false;
 owner.role='researcher';blocked();owner.role='owner';out.agentId='antigravity';blocked();
 out.agentId='codex';assert.equal(capture().text,out.output);
});

test('four seats use different models and return follow-ups to the original participant',async()=>{
 const h=fixture();
 const panel=structuredClone(require('../examples/discussion-four.json'));
 panel.discussion.rounds=2;
 const v=await h.validate(panel);
 assert.ok(v.valid,JSON.stringify(v.errors));
 const models=v.resolvedAssignments.map(x=>(x.agy||x.codex).model);
 assert.equal(models.length,9);
 assert.equal(new Set(models).size,4);
 assert.deepEqual(models.slice(0,4),models.slice(4,8));
 assert.equal(models[8],models[0]);
 const r=await h.run(panel);
 assert.equal(r.status,'SUCCEEDED',JSON.stringify(r.error));
 const round=h.calls.find(c=>c.id==='ask2');
 for(const i of [2,3,4])assert.ok(round.prompt.includes('response-'+i));
 panel.discussion.experts.push({preferredAgent:'deepseek_harness'});
 assert.throws(()=>compile(panel),/INVALID_DISCUSSION_EXPERTS/);
});
test('comparison ties, diagnostics and too few examples do not create a model ranking',()=>{
 const {snapshot,history,stats}=require('../src/plan/routing-history');
 const sample=(tied=false,diagnostic=false)=>({
   status:'SUCCEEDED',diagnostic,resolvedPlan:{team:{mode:'competition'},tasks:cx.models.slice(0,2).map(({id},i)=>({
     taskId:'c'+i,role:'researcher',resolvedAssignment:{resolvedAgent:'codex',codex:{kind:'general',model:id}}
   }))},
   executionResult:{tasks:[0,1].map(i=>({taskId:'c'+i,agentId:'codex',status:'SUCCESS',durationMs:100})),
     delivery:{comparison:{winner:'c0',tied,ranking:[{taskId:'c0'},{taskId:'c1'}]}}}
 });
 const scores=rows=>resources.run(defaults,()=>history.run(snapshot({listRuns:()=>rows.map((_,i)=>i),getRun:i=>rows[i]}),
   ()=>cx.models.slice(0,2).map(m=>stats('codex','general',m.id))));
 const few=scores([sample(),sample(),sample(false,true)]);
 assert.deepEqual(few,[{adjustment:0},{adjustment:0}]);
 const tied=scores([sample(true),sample(true),sample(true)]);
 assert.deepEqual(tied[0],tied[1]);assert.equal(tied[0].wins,undefined);
 const ranked=scores([sample(),sample(),sample()]);
 assert.equal(ranked[0].comparisons,3);
 assert.ok(ranked[0].adjustment>ranked[1].adjustment);
 assert.ok(ranked.every(x=>Math.abs(x.adjustment)<=3));
});

test('unavailable AGY blocks a fixed judge before any candidate starts',async()=>{
 const h=fixture();
 const adapter=h.app.current.server.gateway.runtimeRegistry.resolve('antigravity').adapter;
 adapter.healthCheck=async()=>({ok:false,transportHealth:{acp:{available:false}}});
 const r=await h.run(contest);
 assert.equal(r.status,'PLAN_VALIDATION_FAILED');
 assert.ok(r.validation.errors.some(e=>e.message==='AGY_TEXT_ROUTE_UNAVAILABLE'));
 assert.equal(h.calls.length,0);
});
