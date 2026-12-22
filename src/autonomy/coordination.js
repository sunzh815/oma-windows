'use strict';
const fs=require('node:fs'),path=require('node:path');
const {read,alive,check}=require('./files');
const {agents}=require('./budget');
const slot=(root,id)=>path.join(root,'usage','active',id+'.lock');
function occupied(root){
  return Object.fromEntries(agents.map(id=>{
    const p=slot(root,id);
    try{return [id,alive(read(p).pid)];}catch{return [id,fs.existsSync(p)];}
  }));
}
// One slot per CLI across all OMA workflow processes sharing this run store.
const {acquire}=require('./queue');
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
