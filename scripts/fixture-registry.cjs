'use strict';
// Only used by tests with injected in-memory workers. Never modify the installation registry.
const path=require('node:path'),fs=require('node:fs');
module.exports=function fixtureRegistry(dir){
 const template=structuredClone(require('../agents/registry.template.json'));
 const f=path.join(dir,'fixture-registry.json');
 for(const a of Object.values(template.agents)){
   for(const c of Object.values(a.capabilities))c.status='VERIFIED';
 }
 template.agents.antigravity.runtime.textRoute={transport:'acp',profile:require('../src/agents/integrations/antigravity/acp-adapter').TEXT_PROFILE.scope.profile};
 fs.writeFileSync(f,JSON.stringify(template));return f;
};
