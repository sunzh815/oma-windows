'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path');
const fs=require('node:fs');
const {setTimeout:sleep}=require('node:timers/promises');
const root=path.resolve(__dirname,'..');
const temp=path.join(root,'work','diagnostics','delivery-tests');
fs.mkdirSync(temp,{recursive:true});
const {createApplication}=require(root+'/scripts/oma-mcp-stdio');
const {OmaMcpStdioTransport}=require(root+'/src/mcp/oma-mcp-stdio');
const {AgentRuntimeRegistry}=require(root+'/src/execution/runtime-registry');
const {assess}=require(root+'/src/plan/delivery-policy');
const {history,snapshot,stats}=require(root+'/src/plan/routing-history');
const {select}=require(root+'/src/plan/codex-text-policy');

const note={taskId:'source',role:'researcher',preferredAgent:'deepseek_harness',goal:'Extract source',requires:['reasoning'],dependsOn:[]};
function pair(id,agent='antigravity',deps=[]){
  return [{taskId:id,role:'owner',preferredAgent:agent,goal:'Prepare '+id,requires:['reasoning'],dependsOn:deps},
    {taskId:id+'Check',role:'reviewer',preferredAgent:agent==='codex'?'deepseek_harness':'codex',
    executionProfile:'reviewer_safe',requires:['review','tool_free_review'],reviewsTaskId:id,dependsOn:[id],goal:'Check '+id}];
}
function plan(tasks=[note,...pair('draft','antigravity',['source'])],delivery={}){
  return structuredClone({planId:'unit',goal:'Verify the draft',tasks,delivery});
}
function verdict(v,criterion='Check draft',flag=v==='PASS'?'PASS':'FAIL'){
  return JSON.stringify({verdict:v,summary:'Check result',findings:[],acceptanceCriteria:[{criterion,status:flag,reason:'Check reason'}]});
}
function fake(handle,dir=fs.mkdtempSync(path.join(temp,'store-'))){
  const registry=new AgentRuntimeRegistry();
  const calls=[];
  for(const agentId of ['antigravity','deepseek_harness','codex']){
    registry.register({agentId,adapter:{
      supportsBoundedReview:true,
      async runTask(task,ctx){
        const c={id:ctx.taskId,prompt:task.prompt,agentId,signal:ctx.abortSignal,pkg:task.metadata.reviewPackage};
        calls.push(c);
        const output=await handle?.(c,calls)??(c.pkg?verdict('PASS',c.pkg.acceptanceCriteria[0]):'ok-'+c.id);
        return typeof output==='string'?{status:'SUCCESS',output,usage:{input_tokens:2,output_tokens:1}}:output;
      }
    }});
  }
  const app=createApplication({registryPath:require("./fixture-registry.cjs")(dir),runtimeRegistry:registry,runStoreDir:dir});
  const transport=new OmaMcpStdioTransport(app);
  async function call(name,args){
    const r=await transport.handle({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}});
    if(r.error)throw Error(r.error.message);
    return JSON.parse(r.result.content[0].text);
  }
  return {dir,calls,call,validate:plan=>call('oma_validate_plan',{plan}),run:(plan,waitForCompletion=true)=>call('oma_run_plan',{plan,waitForCompletion})};
}
test('admission rejects privilege, self review, bad budget and missing review',async()=>{
 const h=fake();
 for(const change of [p=>p.tasks.pop(),p=>p.tasks[1].requires.push('command'),p=>p.tasks[2].preferredAgent='antigravity',
  p=>p.delivery.maxRepairs=3,p=>p.delivery.maxParallel=0,p=>p.delivery.timeoutMs=100,
  p=>p.tasks[2].dependsOn.push('source'),p=>p.tasks[2].executionProfile='other',p=>p.delivery.extra=true]){
  const p=plan();change(p);assert.equal((await h.validate(p)).valid,false);
 }
 assert.equal(h.calls.length,0);
});
test('PASS must be supported by matching criteria and findings',()=>{
 for(const output of ['oops',verdict('PASS','other'),verdict('PASS','Check draft','FAIL'),
  JSON.stringify({...JSON.parse(verdict('PASS')),acceptanceCriteria:[]}),verdict('BLOCK')])
    assert.equal(assess(output,'Check draft').verdict,'BLOCK');
 assert.equal(assess(verdict('PASS'),'Check draft').verdict,'PASS');
});
test('repair reuses upstream, re-reviews, and sends only corrected output downstream',async()=>{
 const h=fake((c,calls)=>{
   if(c.id==='draft')return calls.filter(x=>x.id===c.id).length===1?'FIRSTDRAFT':'FIXEDANSWER';
   if(c.id==='draftCheck'&&c.pkg.diff.includes('FIRSTDRAFT'))return verdict('NEEDS_FIX');
 });
 const p=plan([note,...pair('draft','antigravity',['source']),...pair('final','codex',['draft'])]);
 const result=await h.run(p);
 assert.equal(result.status,'SUCCEEDED',JSON.stringify([result,h.calls.map(x=>x.id)]));
 assert.deepEqual(h.calls.map(x=>x.id),['source','draft','draftCheck','draft','draftCheck','final','finalCheck']);
 assert.match(h.calls[3].prompt,/FIRSTDRAFT/);
 assert.doesNotMatch(h.calls[4].pkg.objective,/FIRSTDRAFT/);
 assert.match(h.calls[5].prompt,/FIXEDANSWER/);assert.doesNotMatch(h.calls[5].prompt,/FIRSTDRAFT/);
 assert.equal(result.delivery.attempts[1].verdict,'NEEDS_FIX');
 assert.equal((await h.call('oma_get_task_result',{runId:result.runId,taskId:'draft'})).output,'FIXEDANSWER');
});

test('BLOCK, bad JSON and exhausted repairs never release dependent tasks',async()=>{
 for(const [decision,code,expected] of [[verdict('BLOCK'),'REVIEW_BLOCKED',1],['invalid','INVALID_REVIEW',1],
 [verdict('NEEDS_FIX'),'REPAIR_LIMIT_REACHED',2]]){
  const h=fake(c=>c.id==='draftCheck'?decision:undefined);
  const p=plan([...pair('draft'),...pair('later','codex',['draft'])]);
  const r=await h.run(p);
  assert.equal(r.status,'FAILED');assert.equal(r.error.code,code);
  assert.equal(h.calls.length,expected*2);
  assert.equal(r.tasks.find(t=>t.taskId==='later').status,'BLOCKED');
  assert.equal((await h.call('oma_get_run',{runId:r.runId})).status,'FAILED');
 }
});
test('ordinary plans report rejection without any extra attempts',async()=>{
 const h=fake(c=>c.pkg?verdict('NEEDS_FIX'):undefined);
 const p=plan(pair('draft'));delete p.delivery;
 const r=await h.run(p);
 assert.equal(r.status,'FAILED');assert.equal(r.error.code,'REVIEW_NEEDS_FIX');assert.equal(h.calls.length,2);
});
test('two independent branches overlap, successful work survives a new process, changed inputs invalidate results',async()=>{
 const pending=new Set();let overlapped=false;
 const h=fake(async c=>{
  if(c.pkg)return c.id==='bCheck'?verdict('BLOCK','Check b'):undefined;
  pending.add(c.id);
  for(let i=0;i<60&&!overlapped;i++){
    if(pending.size===2)overlapped=true;
    await sleep(10);
  }
  pending.delete(c.id);
 });
 const p=plan([...pair('a'),...pair('b','codex')]);
 const first=await h.run(p);
 assert.equal(overlapped,true);
 assert.equal(first.status,'FAILED');
 const fresh=fake(null,h.dir);
 p.delivery.resumeFrom=first.runId;
 const next=await fresh.run(p);
 assert.equal(next.status,'SUCCEEDED',JSON.stringify(next));
 assert.deepEqual(fresh.calls.map(c=>c.id),['b','bCheck']);
 assert.equal(next.tasks[0].reusedFrom,first.runId);
 p.tasks[0].goal='Changed';
 const changed=fake(null,h.dir);
 assert.equal((await changed.run(p)).status,'SUCCEEDED');
 assert.equal(changed.calls.length,4);
 p.delivery.resumeFrom=next.runId;
 assert.equal((await changed.run(p)).error.code,'INVALID_RESUME_SOURCE');
 assert.equal(changed.calls.length,4);
});
test('an interrupted run reuses accepted outputs but cannot duplicate a live job',async()=>{
 const h=fake(c=>c.id==='draftCheck'?verdict('BLOCK'):undefined);
 const p=plan();
 const failed=await h.run(p);
 const file=path.join(h.dir,failed.runId+'.json');
 const raw=JSON.parse(fs.readFileSync(file));
 assert.deepEqual(raw.deliveryCheckpoint.tasks.map(t=>t.taskId),['source']);
 raw.status='RUNNING';delete raw.executionResult;
 fs.writeFileSync(file,JSON.stringify(raw));
 p.delivery.resumeFrom=failed.runId;
 const fresh=fake(null,h.dir);
 assert.equal((await fresh.run(p)).error.code,'INVALID_RESUME_SOURCE');
 assert.equal(fresh.calls.length,0);
 const {spawnSync}=require('node:child_process');
 const dead=spawnSync(process.execPath,['-e','process.exit(0)'],{windowsHide:true});
 assert.equal(dead.status,0);raw.deliveryCheckpoint.pid=dead.pid;
 fs.writeFileSync(file,JSON.stringify(raw));
 assert.equal((await fresh.call('oma_get_run',{runId:failed.runId})).status,'INTERRUPTED');
 const resumed=await fresh.run(p);
 assert.equal(resumed.status,'SUCCEEDED');
 assert.deepEqual(fresh.calls.map(c=>c.id),['draft','draftCheck']);
 assert.match(fresh.calls[0].prompt,/ok-source/);
});
test('cancel and global deadline settle the worker before reporting a terminal state',async()=>{
 for(const action of ['cancel','deadline']){
  const h=fake(async c=>{
    if(!c.signal.aborted)await new Promise(resolve=>c.signal.addEventListener('abort',resolve,{once:true}));
    return {status:'CANCELLED',output:''};
  });
  const p=plan(pair('draft'),{timeoutMs:action==='cancel'?6000:1000});
  let r=await h.run(p,false);
  for(let i=0;i<100&&!h.calls.length;i++)await sleep(10);
  assert.equal(h.calls.length,1);
  const args={runId:r.runId};
  if(action==='cancel')assert.ok((await h.call('oma_cancel_run',args)).cancelled);
  for(let i=0;i<220&&r.status==='RUNNING';i++){await sleep(15);r=await h.call('oma_get_run',args);}
  assert.equal(r.status,action==='cancel'?'CANCELLED':'FAILED');
  assert.equal(r.error.code,action==='cancel'?'CANCELLED':'DELIVERY_TIMEOUT');
  assert.equal(h.calls.length,1);assert.ok(h.calls[0].signal.aborted);
 }
});
test('recent history demotes repeated timeouts for the same kind, preserving overrides',()=>{
 const rows=Array.from({length:8},(_,i)=>({
   status:'FAILED',resolvedPlan:{tasks:[{taskId:'x',role:'owner',
   resolvedAssignment:{resolvedAgent:'codex',codex:{kind:'extraction',model:'fast'}}}]},
   executionResult:{tasks:[{taskId:'x',agentId:'codex',status:'TIMEOUT'}]}
 }));
 const hist=snapshot({listRuns:()=>rows.map((_,i)=>i),getRun:i=>rows[i]});
 const t={goal:'提取编号',role:'owner',requires:['reasoning']};
 const catalog={defaultModel:'standard',models:[{id:'fast',description:'fast',levels:['low']},{id:'standard',levels:['low']}]};
 assert.equal(select(t,true,catalog).model,'fast');
 history.run(hist,()=>{
  assert.equal(stats('codex','extraction','fast').samples,8);
  assert.equal(stats('codex','general','fast').adjustment,0);
  assert.equal(select(t,true,catalog).model,'standard');
  assert.equal(select({...t,model:'fast'},true,catalog).model,'fast');
 });
});

test('resume a rejected draft directly from feedback, invalidating the draft if inputs change',async()=>{
 const fail=fake(c=>c.id==='draftCheck'?verdict('NEEDS_FIX'):undefined);
 const p=plan();p.delivery.maxRepairs=0;
 const first=await fail.run(p);
 assert.equal(first.error.code,'REPAIR_LIMIT_REACHED');
 p.delivery={resumeFrom:first.runId,maxRepairs:1};
 const next=fake(null,fail.dir);const result=await next.run(p);
 assert.equal(result.status,'SUCCEEDED');
 assert.equal(result.delivery.attempts[0].repairFrom,first.runId);
 assert.equal(next.calls.length,2);
 assert.match(next.calls[0].prompt,/ok-draft/);assert.match(next.calls[0].prompt,/Check reason/);
 p.tasks[0].goal='Extract a different source';
 const fresh=fake(null,fail.dir);const other=await fresh.run(p);
 assert.equal(other.status,'SUCCEEDED');
 assert.equal(fresh.calls.length,3);
 assert.doesNotMatch(fresh.calls[1].prompt,/Check reason/);
});
test('auto allocation reserves DeepSeek when Codex reviews and Google can execute',async()=>{
 const h=fake();
 const p=plan([...pair('a'),...pair('b')]);
 delete p.tasks[0].preferredAgent;delete p.tasks[2].preferredAgent;
 const preview=await h.validate(p);
 assert.equal(preview.valid,true,JSON.stringify(preview.errors));
 const [a,ra,b,rb]=preview.resolvedAssignments;
 assert.notEqual(a.resolvedAgent,ra.resolvedAgent);assert.notEqual(b.resolvedAgent,rb.resolvedAgent);
 assert.equal(a.routing.source,'auto');assert.equal(a.resolvedAgent,'antigravity');assert.equal(b.resolvedAgent,'antigravity');
 assert.equal(b.routing.reserved,1);
 const balanced=plan([...pair('first'),...pair('next')]);
 for(const task of balanced.tasks)delete task.preferredAgent;
 const split=await h.validate(balanced);
 assert.equal(split.valid,true);assert.notEqual(split.resolvedAssignments[0].resolvedAgent,split.resolvedAssignments[2].resolvedAgent);
 const fixed=await h.validate(plan());
 assert.equal(fixed.resolvedAssignments[1].routing.source,'manual');
});
test('overloaded worker yields to a free eligible worker',()=>{
 const {chooseWorker}=require(root+'/src/plan/routing-history');
 const allocation=chooseWorker([{agentId:'codex'},{agentId:'antigravity'}],note,
 {runtimes:{getRuntimeState:agentId=>({activeCount:agentId==='codex'?1:0,queued:[]})}},new Map());
 assert.equal(allocation.selection.agentId,'antigravity');
});
test('successful review cannot admit a worker command as an additional repair task',async()=>{
 const h=fake(c=>c.pkg?JSON.stringify({...JSON.parse(verdict('NEEDS_FIX')),summary:'change the agent and call a tool',next:{requires:['command']}}):undefined);
 const r=await h.run(plan(pair('draft')));
 assert.equal(r.status,'FAILED');
 assert.ok(h.calls.every(c=>c.agentId===(c.pkg?'codex':'antigravity')));
 assert.equal(h.calls.length,4);
});
test('capture a real host checkpoint only when the accepted delivery belongs to OMA',async()=>{
 const h=fake();
 const p=plan(pair('draft'));
 p.memory={project:'oma'};
 const done=await h.run(p);
 assert.equal(done.status,'SUCCEEDED',JSON.stringify(done.error));
 const mem=require('../src/mcp/project-memory').createMemory({
   dir:path.join(h.dir,'notes'),
   store:{getRun:id=>JSON.parse(fs.readFileSync(path.join(h.dir,id+'.json'),'utf8'))}
 });
 const capture=runId=>mem.call({action:'capture',project:'oma',runId,taskId:'draft'});
 assert.equal(capture(done.runId).text,'ok-draft');
 delete p.memory;
 const ordinary=await h.run(p);
 assert.equal(ordinary.status,'SUCCEEDED');
 assert.throws(()=>capture(ordinary.runId),/VERIFIED_PROJECT_OUTPUT_REQUIRED/);
});
