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
const base=directory(path.resolve(__dirname,'../work/diagnostics/oma-ops-20261222/tests'));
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
   if(name==='oma_get_task_result')return {output:entry.output,status:'SUCCESS',...entry.receipt};
   throw Error('unexpected tool');
 }
 const deps={client:'codex-ui',root,memory,call,poll:10,...options};
 const service=createService(deps);
 return {calls,runs,root,memory,service,deps,request:(action,jobId,extra={})=>service.call({action,jobId,...extra}),
   run:(o,wait=true)=>service.call({action:'start',spec:o,wait})};
}
async function until(fn){for(let i=0;i<350;i++){const v=await fn();if(v)return v;await sleep(20);}throw Error('wait failed');}
const {observe}=require('../src/autonomy/monitor');
const report=(h,r)=>h.request('report',r.jobId);
const fixed={...spec,steps:[{id:'one',goal:'task',agent:'codex'}]};
const cx={model:'cx1',thoughtLevel:'medium'};
const agy={model:'gemini-a',thoughtLevel:'medium'};
test('launch evidence does not claim session confirmation and unknown stays unknown',async()=>{
 const r=observe({agent:'codex',model:'cx1',level:'medium'},{codex:{...cx,launched:cx}});
 assert.equal(r.state,'launched');assert.equal(r.confirmed,null);
 assert.equal(observe({agent:'codex',model:'cx1',level:'medium'},{codex:cx}).state,'unknown');
 assert.equal(observe({agent:'deepseek_harness',model:'default'},{}).state,'unknown');
 assert.equal(observe({agent:'antigravity',model:'gemini-a',level:'high'},{agy:{...agy,confirmed:agy}}).state,'mismatch');
 const h=fixture(()=>({receipt:{codex:{...cx,launched:cx}}}));
 const a=await h.run({...fixed,modelEvidence:'observed'});assert.equal(a.status,'SUCCEEDED',a.error);
 assert.equal((await report(h,a)).observations[0].evidence.state,'launched');
});
test('model mismatch withholds result, retries a different authorized route and respects fixed assignments',async()=>{
 const h=fixture(t=>t.preferredAgent==='codex'?{receipt:{codex:{...cx,launched:{...cx,model:'wrong'}}},output:'bad'}:
  {receipt:{agy:{...agy,confirmed:agy}},output:'good'});
 const a=await h.run({...spec,allowDeepSeek:false});
 assert.equal(a.calls,2);assert.equal(a.outputs[0].text,'good');assert.equal(a.observations[1].evidence.state,'confirmed');
 assert.equal((await h.run(fixed)).error,'MODEL_MISMATCH');
 const u=fixture(()=> 'unconfirmed');assert.equal((await u.run({...fixed,modelEvidence:'observed'})).error,'MODEL_UNVERIFIED');
 const b=await h.run({...spec,modelEvidence:'confirmed'});assert.equal(b.calls,1);assert.equal(b.steps[0].agent,'antigravity');
});
test('plans which require two independent session receipts are refused before dispatch',async()=>{
 const h=fixture(()=>'ok');
 await assert.rejects(h.run({...spec,review:true,modelEvidence:'confirmed'}),/INDEPENDENT_EVIDENCE_UNAVAILABLE/);
 await assert.rejects(h.run({...fixed,modelEvidence:'confirmed'}),/INCOMPATIBLE_MODEL_EVIDENCE/);
 const v=await h.run({...spec,steps:[{id:'one',goal:'task',thoughtLevel:'high'}]});
 assert.equal(v.error,'MODEL_MISMATCH');
 assert.equal(h.calls.length,0);
});
test('long repeated ACP chunks stop extending idle time and never expose the text',()=>{
 const {watchProgress,limits}=require('../src/agents/integrations/antigravity/progress-deadline');
 let now=0,reason;
 const w=watchProgress({clock:()=>now,budget:limits(90000,false),schedule:()=>0,clear:()=>{},expire:v=>reason=v});
 const text='same nontrivial content'.repeat(3);
 for(const time of [80000,99000,117000]){now=time;w.progress({sessionUpdate:'agent_message_chunk',content:{type:'text',text}});}
 assert.equal(w.snapshot().ignoredRepeats,2);assert.equal(w.snapshot().progressEvents,1);
 assert.equal(JSON.stringify(w.snapshot()).includes('same nontrivial'),false);
 assert.equal(w.check(125000),false);assert.equal(reason,'IDLE_TIMEOUT');
});
test('repeated rejected draft is stopped before spending another review',async()=>{
 const h=fixture(()=>'too long');const r=await h.run({...spec,maxChars:1,maxRepairs:2});
 assert.equal(r.error,'REVISION_LOOP');assert.equal(r.calls,2);assert.equal(r.outputs.length,0);
});
test('urgent queue overtakes waiting work, never interrupts running work, never reveals foreign IDs',async()=>{
 let finish;
 const h=fixture((t,c)=>c.length===1?new Promise(r=>finish=()=>r('first')):'next');
 const other=createService({...h.deps,client:'oma-control-center'});
 const first=await h.run(fixed,false);await until(()=>finish);
 const b=await h.run({...fixed,priority:'background',goal:'job b'},false);
 const c=await h.run({...fixed,priority:'background',goal:'job c'},false);
 const row=async svc=>(await svc.call({action:'queue'})).providers.find(a=>a.agent==='codex');
 await until(async()=> (await row(h.service)).waiting===2);
 await h.request('priority',c.jobId,{spec:{priority:'urgent'}});
 assert.equal((await h.request('status',c.jobId)).priority,'urgent');
 assert.equal((await row(h.service)).mine[0].jobId,c.jobId);assert.deepEqual((await row(other)).mine,[]);
 assert.equal(h.calls.length,1);finish();
 await until(async()=> (await h.request('status',b.jobId)).status==='SUCCEEDED');
 assert.match(h.calls[1].goal,/job c/);assert.equal((await row(h.service)).waiting,0);
 assert.equal((await h.request('status',first.jobId)).status,'SUCCEEDED');
});
test('explicit quota wait refreshes after a known reset instead of using the reserve',async()=>{
 const c=structuredClone(caps);
 const h=fixture(()=>'ok',{caps:c});const orig=h.deps.call;
 h.deps.call=(n,a)=>{
   if(n==='oma_get_capabilities')c.resourceUsage.codex=a.refreshUsage?available:
     {status:'empty',windows:[{remainingPercent:0,resetAt:new Date(Date.now()+250).toISOString()}]};
   return orig(n,a);
 };
 const r=await h.run({...fixed,waitForQuota:true});assert.equal(r.status,'SUCCEEDED',r.error);
 assert.ok((await report(h,r)).events.some(e=>e.kind==='quota_wait'));assert.equal(r.calls,1);
});
test('board entries are scoped, versioned, bounded, and never combined with blind competition',async()=>{
 const h=fixture(()=>'ok',{launch:()=>{}});
 const r=await h.run({...fixed,unattended:true,shared:true});
 const post=spec=>h.request('post',r.jobId,{spec});
 await assert.rejects(post({revision:0,text:'password: xxx'}),/MEMORY_TEXT/);
 await assert.rejects(post({revision:1,text:'message'}),/STALE_BOARD/);
 await post({revision:0,text:'validated fact 42'});
 assert.equal((await h.request('board',r.jobId)).updates.length,1);
 await assert.rejects(createService({...h.deps,client:'other'}).call({action:'board',jobId:r.jobId}),/JOB_SCOPE/);
 await h.service.worker(r.jobId);assert.match(h.calls[0].goal,/validated fact 42/);
 await h.request('change',r.jobId,{step:'one',patch:{goal:'changed'}});
 assert.deepEqual((await h.request('board',r.jobId)).updates,[]);
 await assert.rejects(h.run({...spec,mode:'expert',shared:true}),/SHARED_BLIND_CONFLICT/);
});
test('a reviewed text result is available to subsequent steps only when explicitly shared',async()=>{
 for(const shared of [false,true]){
   const h=fixture((t,c)=>c.length===1?'accepted value':c.length===2?passing(2):'done');
   const rr=await h.run({...spec,shared,steps:[{id:'aa',goal:'one',review:true},{id:'bb',goal:'two'}]});
   assert.equal(rr.status,'SUCCEEDED',rr.error);
   assert.equal(h.calls.at(-1).goal.includes('accepted value'),shared);
 }
});
test('enough comparable independent corrections add an optional review but never override manual control',()=>{
 const {decide}=require('../src/engineering/value'),{normalize,build}=require('../src/autonomy/planner');
 const doPlan=(sample,extra={})=>{
   const o=normalize({goal:'整理要点',...extra}),plan=build(o,caps);
   const j={intent:plan.intent,status:'SUCCEEDED',options:o,nodes:[{review:true}],events:[{kind:'review_repair'}],calls:[{purpose:'review'}]};
   const value=decide(plan,o,caps,Array(sample).fill(j));return {plan,value};
 };
 assert.equal(doPlan(7).plan.minimumCalls,1);
 assert.equal(doPlan(8).value.reason,'repeated_review_findings');
 for(const opt of [{review:false},{maxCalls:1},{adaptive:false}])assert.equal(doPlan(9,opt).plan.minimumCalls,1);
});

test('release drift distinguishes an old process from a moved repository',()=>{
 const {inventory,compare,criticalDifferences}=require('../src/engineering/deployment');
 const dir=tmp(),p=path.join(directory(path.join(dir,'src/autonomy')),'monitor.js');
 fs.writeFileSync(p,'v1\r\n');const v1=inventory(dir);
 fs.writeFileSync(p,'v1\n');assert.equal(inventory(dir).digest,v1.digest);
 fs.writeFileSync(p,'v2\n');const v2=inventory(dir);
 assert.deepEqual(criticalDifferences(v1,v2),['src/autonomy/monitor.js']);
 assert.deepEqual(compare(v1.digest,v2.digest,v1.digest,'now','old').issues,['RECONNECT','RUNTIME_DRIFT','SOURCE_MOVED']);
 assert.equal(compare(v1.digest,v1.digest,v1.digest,'old','old').state,'verified');
 assert.equal(compare(v1.digest,v1.digest).state,'unbound');
});
test('a native check cannot supply commands or paths and an edited recipe invalidates approval',async()=>{
 const h=fixture(()=>'ok');
 const api=require('../src/engineering/native');
 const src=path.join(tmp(),'native.json'),config=read(path.resolve(__dirname,'../examples/native-checks.json'));
 write(src,config);
 const v=api.materialize('node',src);
 assert.equal(v.approved,false);config.profiles.node.approved=v.digest;write(src,config);
 assert.equal(api.materialize('node',src).approved,true);
 config.profiles.node.files.pop();write(src,config);
 assert.equal(api.materialize('node',src).approved,false);
 config.profiles.node.files=['src/../work/private.json'];write(src,config);
 assert.throws(()=>api.materialize('node',src),/CHECK_PATH/);
 await assert.rejects(h.service.call({action:'checkProfiles',project:'other'}),/PROJECT_NOT_ENABLED/);
 await assert.rejects(api.run({profile:'node',cmd:'whoami'}),/BAD_OPTIONS/);
 await assert.rejects(api.run({profile:'not-listed'}),/CHECK_PROFILE/);
});
