'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const d='../src/agents/integrations/antigravity/';
test('AGY 1.6.4 has separately checked text and scoped ACP bindings',()=>{
 const a=require(d+'acp-adapter'),legacy=require(d+'acp-client'),text=require(d+'adaptive-acp-client');
 const original={acpRelease:{version:legacy.VERSION,sha256:legacy.FINGERPRINT}};
 const profile=a.TEXT_PROFILE.scope;
 assert.deepEqual([profile.tools,profile.filesystem,profile.command,profile.includeDefaultCustomizations],['none','none','none',false]);
 assert.equal(a.bindConfigurationToProfile(original,a.SCOPE.profile),original);
 for(const client of [legacy,text]){
   assert.equal(client.VERSION,'1.6.4');
   assert.equal(client.FINGERPRINT,'a96005a611213c9136a0d54c3b842076c2ee93ee7fd40455e24bd84da1203018');
 }
 const unknown={acpRelease:{version:'unknown',sha256:'invalid'}};
 assert.deepEqual(a.bindConfigurationToProfile(unknown,profile.profile).acpRelease,unknown.acpRelease);
 assert.throws(()=>a.getAcpRuntimeIdentity({executable:__filename}),/Pinned ACP executable changed/);
 const bound=a.bindConfigurationToProfile(original,profile.profile);
 assert.deepEqual(bound.acpRelease,{version:text.VERSION,sha256:text.FINGERPRINT});
 const adapter=new a.AntigravityAcpAdapter({registry:{profile:profile.profile,configBinding:bound},
   identityProvider:()=>({}),runtimeHealth:{canDispatch:()=>true,snapshot:()=>({})},configProvider:()=>({...original,unexpected:true})});
 assert.equal(adapter.healthCheck().error.reason,'ACP_CONFIG_NOT_APPROVED_OR_CHANGED');
 assert.throws(()=>a.getAcpRuntimeIdentity({profile:profile.profile,executable:__filename}),/Pinned ACP executable changed/);
});
test('direct AGY version lookup uses only an exact release fingerprint',()=>{
 const {probeAgyVersion}=require('../src/antigravity-process-adapter');
 const pin=require(d+'acp-client');
 let calls=0;
 const query=()=>{calls++;return 'other';};
 assert.equal(probeAgyVersion('agy',{},query,'sha256:'+pin.FINGERPRINT),pin.VERSION);
 assert.equal(calls,0);
 assert.equal(probeAgyVersion('agy',{},query,'sha256:'+pin.FINGERPRINT.slice(0,-1)+'0'),'other');
 assert.equal(probeAgyVersion('agy',{},query,'sha256:'+pin.FINGERPRINT.slice(0,10)),'other');
 assert.equal(calls,2);
});
test('AGY retries only a stalled version query, once, without a prompt',()=>{
 const {probeAgyVersion}=require('../src/antigravity-process-adapter');
 const timeout=Object.assign(new Error('slow'),{code:'ETIMEDOUT'});
 const seen=[];
 assert.equal(probeAgyVersion('agy',{},(file,args,opts)=>{
   assert.equal(file,'agy');assert.deepEqual(args,['--version']);seen.push(opts.timeout);
   if(seen.length===1)throw timeout;return '1.6.4\n';
 }),'1.6.4');
 assert.deepEqual(seen,[10000,15000]);
 let calls=0;
 assert.throws(()=>probeAgyVersion('agy',{},()=>{calls++;throw timeout}),/slow/);assert.equal(calls,2);
 assert.throws(()=>probeAgyVersion('agy',{},()=>{calls++;throw Error('denied')}),/denied/);assert.equal(calls,3);
});
test('AGY can recover on the next check after a timeout and still honors auth blocks',()=>{
 const {AntigravityProcessAdapter}=require('../src/antigravity-process-adapter');
 const {AgyRuntimeHealth}=require(d+'runtime-health');
 const runtimeHealth=new AgyRuntimeHealth();let calls=0;
 const adapter=new AntigravityProcessAdapter({launcherPath:__filename,runtimeHealth,identityProvider:()=>{
   if(++calls===1)throw Object.assign(Error('slow'),{code:'ETIMEDOUT'});
   return {executable:'agy',version:'1.6.4'};
 }});
 assert.equal(adapter.healthCheck().error.code,'AGY_VERSION_TIMEOUT');
 assert.equal(adapter.healthCheck().status,'SUCCESS');
 runtimeHealth.markAuthBlocked({code:'AGY_AUTH_REQUIRED'});
 assert.equal(adapter.healthCheck().details.reason,'AUTH_BLOCKED');assert.equal(calls,2);
});
test('a Codex model refusal is scoped to the affected adapter and never inferred from a timeout',()=>{
 const {available,refused}=require('../src/mcp/codex-catalog');
 const a={},b={},info={models:[{id:'a'},{id:'b'}],defaultModel:'a'};
 const err=code=>({status:'ERROR',metadata:{events:[{type:'turn.failed',error:{message:JSON.stringify({error:{code,message:"The 'a' model is not supported"}})}}]}});
 assert.equal(refused(a,'a',err('timeout')),false);
 assert.equal(refused(a,'b',err('model_not_found')),false);
 assert.equal(refused(a,'a',err('model_not_found')),true);
 assert.equal(available(a,info).defaultModel,'b');assert.equal(available(b,info).models.length,2);
});
