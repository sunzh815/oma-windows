'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),crypto=require('node:crypto');
const {EventEmitter}=require('node:events');
const {Writable,PassThrough}=require('node:stream');
const {runAgyText,VERSION}=require('../src/agents/integrations/antigravity/adaptive-acp-client');
const {progressFor}=require('../src/agents/integrations/antigravity/progress-deadline');

const {test}=require('node:test');
async function simulate(action){
const pid=999990;
const controller=new AbortController();
let cancelled=0;
let identity,closed=false;
function spawnProcess() {
 const c=new EventEmitter();
 identity={pid,parentPid:process.pid,creationDate:new Date().toISOString()};
 const send=msg=>c.stdout.write(JSON.stringify({jsonrpc:'2.0',...msg})+'\n');
 c.pid=pid;c.stdout=new PassThrough();c.stderr=new PassThrough();
 const chunk=(value,sessionUpdate='agent_thought_chunk')=>send({method:'session/update',params:{sessionId:'mock',update:{sessionUpdate,content:{type:'text',text:value}}}});
 c.stdin=new Writable({
  write(buf,enc,cb){
   const {method,id}=JSON.parse(buf);
   if(method==='session/cancel')cancelled++;
   if(method==='initialize')send({id,result:{protocolVersion:1,agentInfo:{version:VERSION}}});
   if(method==='session/new')send({id,result:{sessionId:'mock',configOptions:[]}});
   if(method==='session/prompt'){
    chunk('progress');
    if(action==='cancel')setImmediate(()=>controller.abort());
    if(action==='tool')setImmediate(()=>send({id:400,method:'session/request_permission',params:{sessionId:'mock'}}));
   }
   cb();
  },
  final(cb){closed=true;cb();setImmediate(()=>c.emit('close',0,null));}
 });
 return c;
}

 const result=await runAgyText({prompt:'mock',leaseName:'\\\\.\\pipe\\oma-agt-mock-'+process.pid,signal:controller.signal,timeoutMs:250,explicitTimeout:true,taskId:'sim',runId:'sim',executable:__filename,
  expectedFingerprint:crypto.createHash('sha256').update(fs.readFileSync(__filename)).digest('hex'),
  workRoot:require('node:path').join(__dirname,'../work/tests/agy-lifecycle'),spawnProcess,inspectProcess:async()=>closed?null:identity,listProcesses:async()=>[],
  processTracker:{start(){},recordInspectedRoot:()=>true,finish:async()=>({complete:true,observed:[identity]})},
  forceKillTree:()=>{throw Error('unexpected force kill')}});

 assert.equal(result.metadata.settled,true);
 assert.deepEqual(progressFor('sim'),[]);
 assert.equal(result.response,'');
 assert.equal(cancelled,action==='tool'?0:1);
 return result;
}
test('explicit deadline cancels one ACP session and reports timeout after cleanup',async()=>{
 const result=await simulate('timeout');
 assert.equal(result.status,'TIMEOUT');
 assert.equal(result.metadata.deadline.reason,'HARD_TIMEOUT');
});
test('operator cancellation cancels ACP and removes progress observer',async()=>{
 const result=await simulate('cancel');
 assert.equal(result.status,'CANCELLED');
 assert.equal(result.metadata.deadline.reason,null);
});
test('a permission request is still denied and cannot extend time',async()=>{
 const result=await simulate('tool');
 assert.equal(result.status,'ERROR');
 assert.equal(result.error.code,'TOOL_FREE_POLICY_VIOLATION');
});
