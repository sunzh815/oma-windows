'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const d='../src/agents/integrations/antigravity/';
test('text pin is independent of the scoped ACP release and fails on changes',()=>{
 const a=require(d+'acp-adapter'),legacy=require(d+'acp-client'),text=require(d+'adaptive-acp-client');
 const original={acpRelease:{version:legacy.VERSION,sha256:legacy.FINGERPRINT}};
 const profile=a.TEXT_PROFILE.scope;
 assert.deepEqual([profile.tools,profile.filesystem,profile.command,profile.includeDefaultCustomizations],['none','none','none',false]);
 assert.equal(a.bindConfigurationToProfile(original,a.SCOPE.profile),original);
 assert.notEqual(legacy.FINGERPRINT,text.FINGERPRINT);
 const bound=a.bindConfigurationToProfile(original,profile.profile);
 assert.deepEqual(bound.acpRelease,{version:text.VERSION,sha256:text.FINGERPRINT});
 const adapter=new a.AntigravityAcpAdapter({registry:{profile:profile.profile,configBinding:bound},
   identityProvider:()=>({}),runtimeHealth:{canDispatch:()=>true,snapshot:()=>({})},configProvider:()=>({...original,unexpected:true})});
 assert.equal(adapter.healthCheck().error.reason,'ACP_CONFIG_NOT_APPROVED_OR_CHANGED');
 assert.throws(()=>a.getAcpRuntimeIdentity({profile:profile.profile,executable:__filename}),/Pinned ACP executable changed/);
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
