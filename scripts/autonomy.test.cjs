'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path');
const {randomUUID}=require('node:crypto');
const {createService}=require('../src/autonomy/service');
const {read,write,directory,lock}=require('../src/autonomy/files');
const {normalize,build,expand}=require('../src/autonomy/planner');
const {createMemory}=require('../src/mcp/project-memory');
const {classify}=require('../src/plan/agy-text-policy');
const {forecast,bonus,routes,reserve,spent,parallel}=require('../src/autonomy/budget');
const {reviewOf}=require('../src/autonomy/steps');
const {sleep}=require('../src/autonomy/dispatch');
const code=require('../src/autonomy/code');
const base=directory(path.resolve(__dirname,'../work/diagnostics/oma-next-20261222/tests'));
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
     const route=id==='deepseek_harness'?{}:{[id==='codex'?'codex':'agy']:{model,thoughtLevel:'medium',quotaState:'available'}};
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
test('spoken variants agree on effort, notes do not inflate difficulty',()=>{
 const kind=goal=>classify({goal});
 assert.deepEqual(kind('两个智能体同时改同一份文件，怎么防止相互覆盖？'),kind('两个智能体并发修改同一份文件，怎么防止相互覆盖？'));
 assert.equal(kind('写一条面向用户的新功能通知。').kind,'writing');
 assert.equal(kind('只返回编号【项目记忆 JSON】回滚并发').level,'low');
});
test('reject commands, invalid graphs, local paths, arbitrary planner actions and bad budgets',()=>{
 for(const extra of [{projectOperations:{}},{maxCalls:0},{memory:{project:'bad'}},{steps:[{id:'a',goal:'A',needs:['a']}]},
   {code:{...implementation,file:'../test.js'}},{code:{...implementation,file:'CON.js'}},
   {steps:[{id:'a',goal:'one',code:implementation},{id:'b',goal:'two',code:implementation}]}])
   assert.throws(()=>normalize({...spec,...extra}));
 assert.throws(()=>expand(spec,JSON.stringify({steps:[{id:'a',goal:'work',agent:'codex'}]}),6));
 assert.equal(build(normalize({goal:'完成一个文件解析器'}),caps).nodes[0].kind,'planner');
 assert.equal(build(normalize({goal:'关键决策，评审并发架构和回滚方案'}),caps).nodes.at(-1).kind,'judge');
});
test('forecast needs separated samples in the same window and favors the nearest limiting reset',()=>{
 const now=Date.now(),end=new Date(now+5*3600000).toISOString();
 const w={window:'week',remainingPercent:25,resetAt:end};
 const samples=[{at:now-7200000,pct:50,end,window:'week'},{at:now-3600000,pct:35,end,window:'week'}];
 assert.equal(forecast(now,w,samples).estimatedHoursLeft,2);
 assert.equal(forecast(now,{...w,resetAt:new Date(now+10000).toISOString()},samples).atRisk,undefined);
 assert.equal(forecast(now,w,[]).estimatedHoursLeft,undefined);
 const q={...available,windows:[{remainingPercent:81,hoursUntilReset:4}]};
 assert.ok(bonus(q)>0);assert.ok(bonus({...q,windows:[{...q.windows[0],atRisk:true}]})<0);
 const c={...caps,resourceUsage:{codex:available,gemini:q}};
 assert.equal(routes(c)[0].id,'antigravity');
 assert.equal(parallel({...caps,resourceUsage:{gemini:{status:'low'},codex:available}},3),1);
 const dir=tmp();reserve(dir,'deepseek_harness',1);
 assert.throws(()=>reserve(dir,'deepseek_harness',1),/DAILY_CAP/);assert.equal(spent(dir),1);
});
test('automatic memory selection excludes conflicting, stale, archived or replaced decisions',()=>{
 const dir=tmp(),m=createMemory({dir});
 const call=(action,args)=>m.call({action,project:'oma',...args});
 const remember=(text,args)=>call('remember',{topic:'verification',text,...args});
 const a=remember('PASS requires acceptance reasons');
 const b=remember('PASS requires source evidence');
 const recall=()=>call('recall',{query:'PASS'}).entries;
 assert.equal(recall().length,0);assert.equal(call('audit').entries.length,2);
 const r=remember('PASS requires both reasons and evidence',{supersedes:[a.id,b.id]});
 assert.deepEqual(recall().map(n=>n.id),[r.id]);
 const index=path.join(dir,'oma/index.json'),mt=read(index);
 mt[r.id].confirmedAt='2000-01-01T00:00:00Z';write(index,mt);assert.equal(recall().length,0);
 call('confirm',{id:r.id});assert.equal(recall().length,1);
 call('archive',{id:r.id});assert.equal(recall().length,0);
});
test('automatic planning produces validated dependencies, synthesis and independent acceptance',async()=>{
 const h=fixture(t=>t.goal.startsWith('把目标')?JSON.stringify({steps:[{id:'facts',goal:'提取数据'},{id:'risks',goal:'核查风险',needs:['facts']}]}):
   t.goal.startsWith('独立验收')?passing(2):'findings');
 const r=await h.run({goal:'完成一个项目规划',planner:'model'});
 assert.equal(r.status,'SUCCEEDED',r.error);assert.equal(r.steps.length,4);assert.equal(r.calls,5);
 assert.match(h.calls[2].goal,/findings/);assert.equal(r.steps.at(-1).review,'PASS');
 assert.notEqual(h.calls[3].preferredAgent,h.calls[4].preferredAgent);
});
test('failover preserves a draft when a reviewer fails; no duplicate prompt for owner',async()=>{
 const h=fixture((t,calls)=>calls.length===2?{status:'FAILED',error:{code:'TIMEOUT'}}:calls.length===3?passing(2):'draft');
 const result=await h.run({...spec,review:true});
 assert.equal(result.status,'SUCCEEDED',result.error);assert.equal(result.calls,3);
 assert.equal(result.outputs[0].text,'draft');assert.equal(spent(h.root),1);
 assert.equal(h.calls[1].goal,h.calls[2].goal);
});
test('manual assignment is fixed; alternate automatic provider succeeds within a strict budget',async()=>{
 const h=fixture(t=>t.preferredAgent==='codex'?{status:'FAILED',error:{code:'TIMEOUT'}}:'backup');
 const r=await h.run(spec);assert.equal(r.outputs[0].text,'backup');
 assert.equal((await h.run({...spec,maxCalls:1})).error,'CALL_LIMIT');
 const fixed=await h.run({...spec,steps:[{id:'only',goal:'manual',agent:'codex'}]});
 assert.equal(fixed.status,'FAILED');assert.equal(fixed.calls,1);
});
test('automated lengths and independent review cannot be bypassed by a bare PASS',async()=>{
 const h=fixture((t,rows)=>rows.length===1?'12345678':'短');
 const r=await h.run({...spec,maxChars:2});
 assert.equal(r.outputs[0].text,'短');assert.equal(r.calls,2);
 assert.throws(()=>reviewOf('PASS',['requirement']));
 assert.throws(()=>reviewOf('{"verdict":"PASS","checks":[{"index":1,"pass":false,"evidence":"fail"}]}',['criterion']));
});
test('code candidate fails real test, changes worker, passes all tests, review and staged patch',async()=>{
 const h=fixture((t,rows)=>t.goal.startsWith('独立验收')?passing(3):rows.length===1?'module.exports=x=>x':'module.exports=x=>x+1');
 const r=await h.run({...spec,code:implementation});
 assert.equal(r.status,'SUCCEEDED',r.error);
 assert.equal(r.calls,3);assert.equal(r.steps[0].repairs,1);
 assert.notEqual(h.calls[0].preferredAgent,h.calls[1].preferredAgent);
 const a=r.outputs[0].artifact;assert.ok(a.testEvidence.passed);assert.equal(a.review.verdict,'PASS');
 assert.match(fs.readFileSync(a.path+'.patch','utf8'),/diff --git a\/increment.js/);
 fs.appendFileSync(a.path,'\nchanged');await assert.rejects(h.request('report',r.jobId),/ARTIFACT_DRIFT/);
});
test('WASM runtime denies access to host bindings and stops a runaway loop',async()=>{
 for(const src of ['module.exports=x=>process.env','module.exports=x=>require("node:fs")','while(true){}','module.exports=;'])
   assert.equal((await code.run(src,tests)).passed,false);
});

test('changing one branch reruns only descendants, rollback restores checked version',async()=>{
 const h=fixture((t,rows)=>'answer '+rows.length);
 const o={...spec,steps:[{id:'front',goal:'web'},{id:'back',goal:'api'},{id:'combine',goal:'both',needs:['front','back']}]};
 const a=await h.run(o);assert.equal(a.calls,3);const id=a.jobId;
 const edit=await h.request('change',id,{step:'front',patch:{goal:'dark web UI',agent:'antigravity',model:'gemini-a'}});
 assert.equal(edit.revision,1);assert.deepEqual(edit.steps.map(t=>t.status),['PENDING','DONE','PENDING']);
 const b=await h.request('resume',id,{wait:true});
 assert.equal(b.calls,5);assert.equal(b.outputs[0].text,'answer 5');
 assert.equal(h.calls[3].preferredAgent,'antigravity');assert.match(h.calls[3].goal,/dark web UI/);
 const previous=await h.request('rollback',id,{revision:0});
 assert.equal(previous.revision,2);assert.equal(previous.outputs[0].text,'answer 3');
 const other=createService({...h.deps,client:'deepseek-harness'});
 await assert.rejects(other.call({action:'report',jobId:id}),/JOB_SCOPE/);
});
test('live pause cancels pending work, priority affects order after resume, cancellation is final',async()=>{
 const h=fixture((t,calls)=>calls.length===1?{status:'RUNNING'}:'done');
 const r=await h.run({...spec,steps:[{id:'first',goal:'first'},{id:'second',goal:'second'}]},false);
 await until(()=>h.runs.size);
 await h.request('pause',r.jobId);
 await until(async()=> (await h.request('status',r.jobId)).status==='PAUSED');
 assert.equal([...h.runs.values()][0].status,'CANCELLED');
 await h.request('prioritize',r.jobId,{step:'second'});
 const done=await h.request('resume',r.jobId,{wait:true});
 assert.equal(done.status,'SUCCEEDED');assert.match(h.calls[1].goal,/second/);
 const c=fixture(()=>({status:'RUNNING'})),job=await c.run(spec,false);
 await until(()=>c.runs.size);
 await c.request('cancel',job.jobId);
 await until(async()=>(await c.request('status',job.jobId)).status==='CANCELLED');
 await assert.rejects(c.request('resume',job.jobId),/CANNOT_RESUME/);
});
test('deadline stops running task and never rolls budget forward on resume',{timeout:30000},async t=>{
 // Advance the clock at dispatch. Slow disk writes before dispatch must not turn
 // this into the separate case where the task expires before it ever starts.
 let now=Date.now();
 t.mock.method(Date,'now',()=>now);
 const h=fixture(()=>{now+=1000;return {status:'RUNNING'};});
 const a=await h.run({...spec,timeoutMs:1000});
 assert.equal(a.error,'TIME_LIMIT');assert.equal(a.calls,1);
 assert.equal([...h.runs.values()][0].status,'CANCELLED');
 await assert.rejects(h.request('resume',a.jobId),/BUDGET_EXPIRED/);
});
test('deadline reached before dispatch consumes no calls',{timeout:30000},async t=>{
 let now=Date.now();
 t.mock.method(Date,'now',()=>now);
 const h=fixture(()=>assert.fail('expired job dispatched'));
 const original=h.deps.call;
 h.deps.call=(name,args)=>{
   if(name==='oma_validate_plan')now+=1000;
   return original(name,args);
 };
 const a=await h.run({...spec,timeoutMs:1000});
 assert.equal(a.error,'TIME_LIMIT');assert.equal(h.calls.length,0);
});
test('recovery after abandoned lease keeps finished outputs and does not create a second active owner',async()=>{
 const launches=[];
 const h=fixture(()=> 'resumed',{launch:id=>launches.push(id)});
 const a=await h.run({...spec,unattended:true,steps:[{id:'first',goal:'draft'},{id:'second',goal:'go',needs:['first']}]});
 const file=path.join(h.root,a.jobId,'state.json'),j=read(file),l=path.join(h.root,a.jobId,'owner.lock');
 j.nodes[0].status='DONE';j.nodes[0].output='kept';
 j.nodes[1].status='RUNNING';j.status='RUNNING';write(file,j);
 const release=lock(l);h.service.recover();assert.equal(launches.length,1);
 assert.equal(await h.service.worker(a.jobId),undefined);release();
 write(l,{pid:2147483646,id:randomUUID()});
 h.service.recover();assert.equal(launches.length,2);
 const r=await h.service.worker(a.jobId);assert.equal(r.status,'SUCCEEDED');
 assert.equal(h.calls.length,1);assert.match(h.calls[0].goal,/kept/);
 h.service.recover();assert.equal(launches.length,2);
});
test('explicit memory retrieval and feedback stay scoped; unrelated work never adds a note',async()=>{
 const h=fixture();
 const m=(action,args)=>h.memory.call({project:'oma',action,...args});
 m('remember',{text:'verification PASS evidence rule'});
 const a=await h.run({...spec,goal:'PASS verification'});
 assert.equal(a.memoryIds.length,0);assert.equal(m('list').entries.length,1);
 const b=await h.run({...spec,goal:'PASS verification',memory:{project:'oma',auto:true}});
 assert.equal(b.memoryIds.length,1);assert.match(h.calls[1].goal,/evidence rule/);
 assert.equal(m('list').entries.find(r=>r.kind==='handoff').kind,'handoff');
});
test('expert verdict is blind, uses distinct models, transfers only the selected output',async()=>{
 const h=fixture((t,rows)=>rows.length===3?JSON.stringify({winner:'A',reviews:[
   {label:'A',scores:[5,5],reason:'specific'},{label:'B',scores:[4,4],reason:'incomplete'}]}):'draft '+rows.length);
 const a=await h.run({...spec,mode:'expert'});
 assert.equal(a.status,'SUCCEEDED',a.error);assert.equal(a.calls,3);
 assert.doesNotMatch(h.calls[2].goal,/cx1|gemini-|codex|candidate/);
 assert.ok(['draft 1','draft 2'].includes(a.outputs[0].text));
});
test('insufficient verdict, invalid code or unsupported permission request never release an artifact',async()=>{
 const h=fixture(()=> 'bad JS');
 const a=await h.run({...spec,code:implementation,maxRepairs:0});
 assert.equal(a.status,'FAILED');assert.equal(a.outputs.length,0);
 assert.equal(fs.existsSync(path.join(h.root,a.jobId,'artifacts')),false);
 await assert.rejects(h.run({...spec,steps:[{id:'read',goal:'read',requires:['command']}]}));
});
test('two code candidates run isolated acceptance and independent review, bundle includes only selected module',async()=>{
 const h=fixture(t=>{
   if(t.goal.startsWith('独立验收'))return passing(3);
   if(t.goal.startsWith('对两个'))return JSON.stringify({winner:'B',reviews:[
    {label:'A',scores:[3,4],reason:'ok'},{label:'B',scores:[5,4],reason:'clear'}]});
   return t.preferredAgent==='codex'?'module.exports=x=>x+1':'module.exports=x=>1+x';
 });
 const r=await h.run({...spec,mode:'expert',parallel:2,code:implementation});
 assert.equal(r.status,'SUCCEEDED',r.error);
 assert.equal(r.calls,5);assert.equal(r.byAgent.deepseek_harness,undefined);
 assert.equal(r.steps.filter(s=>s.tests).length,2);
 assert.equal(r.steps.filter(s=>s.review==='PASS').length,2);
 assert.deepEqual(r.bundle.files,['increment.js']);
 assert.equal(fs.readFileSync(r.bundle.path,'utf8'),fs.readFileSync(r.outputs[0].artifact.path+'.patch','utf8'));
 assert.ok(r.outputs[0].artifact.path.includes('artifacts'));
});
test('a malformed judge vote is retried with a different model while keeping both drafts',async()=>{
 const h=fixture((t,rows)=>rows.length===4?JSON.stringify({winner:'B',reviews:[
   {label:'A',scores:[1,2],reason:'weak'},{label:'B',scores:[4,5],reason:'clear'}]}):'draft '+rows.length);
 const a=await h.run({...spec,mode:'expert'});assert.equal(a.status,'SUCCEEDED',a.error);
 assert.equal(a.calls,4);assert.equal(h.calls[2].goal,h.calls[3].goal);
 assert.notEqual(h.calls[2].preferredAgent+'/'+h.calls[2].model,h.calls[3].preferredAgent+'/'+h.calls[3].model);
});
test('two independent files become one patch without overwriting files in a working tree',async()=>{
 const h=fixture(t=>t.goal.startsWith('独立验收')?passing(3):'module.exports=x=>x+1');
 const r=await h.run({...spec,steps:[{id:'one',goal:'first',code:implementation},
   {id:'two',goal:'second',code:{...implementation,file:'two.cjs',base:'module.exports=x=>0'}}]});
 assert.equal(r.status,'SUCCEEDED',r.error);
 assert.equal(r.bundle.files.length,2);assert.match(fs.readFileSync(r.bundle.path,'utf8'),/No newline at end of file/);
 fs.appendFileSync(r.bundle.path,'tampered');await assert.rejects(h.request('report',r.jobId),/ARTIFACT_DRIFT/);
});
test('module must export a real function; a top-level return cannot replace a test result',async()=>{
 assert.equal((await code.run('return "3";',[tests[0]])).passed,false);
});

test('live reassignment cancels the active step, rejects invalid controls, and resumes on the requested model',async()=>{
 const h=fixture((t,rows)=>rows.length===1?{status:'RUNNING'}:'revised');
 const r=await h.run(spec,false);
 await until(()=>h.runs.size);
 await assert.rejects(h.request('change',r.jobId,{step:'missing',patch:{goal:'x'}}),/INVALID_CHANGE_TARGET/);
 assert.equal([...h.runs.values()][0].status,'RUNNING');
 await h.request('change',r.jobId,{step:'answer',patch:{goal:'new requirement',agent:'antigravity',model:'gemini-b'}});
 await until(async()=> (await h.request('status',r.jobId)).status==='PAUSED');
 const done=await h.request('resume',r.jobId,{wait:true});
 assert.equal(done.status,'SUCCEEDED');assert.equal(done.steps[0].model,'gemini-b');
 assert.match(h.calls[1].goal,/new requirement/);
 assert.equal([...h.runs.values()][0].status,'CANCELLED');
});
test('forget before dispatch of dependent step blocks future reuse of memory',async()=>{
 let h,entry;
 h=fixture(()=>{h.memory.call({project:'oma',action:'forget',ids:[entry.id]});return 'ok';});
 entry=h.memory.call({project:'oma',action:'remember',text:'Only share with this job'});
 const r=await h.run({...spec,memory:{project:'oma',ids:[entry.id]},steps:[{id:'a',goal:'one'},{id:'b',goal:'two',needs:['a']}]});
 assert.equal(r.status,'FAILED');assert.equal(r.error,'MEMORY_CHANGED');assert.equal(h.calls.length,1);
});
test('Windows line endings normalize when generating a portable unified patch',()=>{
 assert.equal(code.patch('a.js','a\r\nb\r\n','c\r\n'),code.patch('a.js','a\nb\n','c\n'));
});
