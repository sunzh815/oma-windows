'use strict';
const fs=require('node:fs'),path=require('node:path');
const {lock,read,alive,check,directory}=require('./files');
const {agents}=require('./budget');
const slot=(root,id)=>path.join(root,'usage','active',id+'.lock');
function occupied(root){
  return Object.fromEntries(agents.map(id=>{
    const p=slot(root,id);
    try{return [id,alive(read(p).pid)];}catch{return [id,fs.existsSync(p)];}
  }));
}
// One slot per CLI across all OMA workflow processes sharing this run store.
async function acquire(ctx,id,ensure){
  const p=slot(ctx.root,id);
  directory(path.dirname(p));
  let waiting;
  for(;;){
    ensure(ctx);
    const release=lock(p);
    if(release){
      try{if(waiting)ctx.event('slot_acquired',{agent:id,waitMs:Date.now()-waiting});}
      catch(e){release();throw e;}
      return release;
    }
    if(!waiting){waiting=Date.now();ctx.event('slot_wait',{agent:id});}
    await new Promise(resolve=>setTimeout(resolve,100));
  }
}
function reserveReviews(job,step,purpose){
  const reserve=job.nodes.filter(n=>n.status!=='DONE'&&n.status!=='FAILED'&&
    (n.code||n.review||n.kind==='module')&&!(n===step&&purpose==='review')&&
    !job.calls.some(c=>c.step===n.id&&c.purpose==='review'&&['RESERVED','RUNNING'].includes(c.status))).length;
  check(job.calls.length+reserve<job.options.maxCalls,'REVIEW_BUDGET_RESERVED');
  return reserve;
}
function checkpoint(job,s,purpose,from,to,reason){
  return {revision:job.revision,step:s.id,purpose,from,to,reason,completed:(s.needs||[]).filter(id=>job.nodes.some(n=>n.id===id&&n.status==='DONE')),
    testsPassed:s.evidence?.results?.filter(t=>t.passed).length??0,requiredCases:s.casebook?.filter(t=>t.status==='required').map(t=>t.id)||[],
    hasDraft:!!s.draft,repairs:s.repairs||0,callsLeft:job.options.maxCalls-job.calls.length,deadline:job.deadline};
}
module.exports={occupied,acquire,reserveReviews,checkpoint};
