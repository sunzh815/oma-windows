'use strict';
const fs=require('node:fs'),path=require('node:path');
const {runAgyText}=require('../agents/integrations/antigravity/adaptive-acp-client');
const {parseCatalog}=require('../plan/agy-text-policy');
const root=path.resolve(__dirname,'../../work/diagnostics/agy-catalog');
const ttl=60000;
let cached,reading;
async function inspect() {
  const result=await runAgyText({prompt:'Inspect session only',inspectSessionOnly:true,
    workRoot:root,includeDefaultCustomizations:false,timeoutMs:20000});
  if(result.status!=='INSPECTED'||!result.metadata.settled)throw Error(result.error?.code||'AGY_MODEL_PROBE_FAILED');
  const record=JSON.parse(fs.readFileSync(path.join(result.metadata.evidence,'result.json'),'utf8'));
  if(record.timingMs.promptRequested || record.toolInvocations || !record.cleanupComplete) throw Error('AGY_MODEL_PROBE_INVALID');
  return parseCatalog(record.sessionOptions);
}
// Inventory and lease checks run before ACP starts. A single recheck covers
// short collisions with another local client's discovery. Never retry a prompt.
async function discover() {
  try {return await inspect();}
  catch(error){
    if(!['AGY_TEXT_CLIENT_BUSY','AGY_PROCESS_BUSY','AGY_PROCESS_INVENTORY_UNAVAILABLE'].includes(error.code)) throw error;
    await new Promise(resolve=>setTimeout(resolve,1200));
    return inspect();
  }
}
function invalidate(){cached=null;}
async function catalog(refresh=false) {
  if(!refresh && cached && Date.now()-Date.parse(cached.observedAt)<ttl) return cached;
  if(!reading){
    cached=null;
    reading=discover().then(value=>cached=value).finally(()=>{reading=null;});
  }
  return reading;
}
module.exports={catalog,invalidate};
