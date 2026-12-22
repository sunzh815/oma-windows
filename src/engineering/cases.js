'use strict';
// Keep findings apart from the replaceable working draft. Only accepted inputs become gates.
const {check}=require('../autonomy/files');
const {sha}=require('../autonomy/code');
function key(t){return JSON.stringify([t.path,t.export??null,t.args]);}
function book(s){
  if(!s.casebook){
    s.casebook=[];
    for(const t of s.addedTests||[])add(s,t,true);
    for(const t of s.disputed||[])add(s,t,false);
    for(const t of s.feedback?.counterexamples||[]){
      add(s,t,true);s.casebook.find(f=>f.id===sha(key(t)).slice(0,20)).status='required';
    }
  }
  return s.casebook;
}
function add(s,test,passed){
  const list=book(s),id=sha(key(test)).slice(0,20);
  if(!list.some(r=>r.id===id))list.push({id,test,status:passed?'required':'pending',
    firstPassed:passed,round:s.repairs||0,proposer:s.challenger});
}
function pending(s){return book(s).filter(r=>r.status==='pending');}
function required(s){return book(s).filter(r=>r.status==='required').map(r=>r.test);}
function resolve(s,raw,review){
  const open=pending(s);
  if(!open.length)return;
  const choices=raw.decisions??[];
  check(Array.isArray(choices)&&new Set(choices.map(r=>r?.id)).size===choices.length&&choices.every(r=>
    open.some(o=>o.id===r?.id)&&['CONFIRM','DISMISS'].includes(r.action)&&typeof r.reason==='string'&&
    r.reason.trim()&&r.reason.length<=700),'INVALID_CASE_DECISION');
  const decisions=open.map(f=>{
    const choice=choices.find(r=>r.id===f.id);
    if(choice?.action==='DISMISS')return {status:'dismissed',reason:choice.reason};
    check(review.verdict==='NEEDS_FIX','UNRESOLVED_COUNTEREXAMPLE');
    return {status:'required',reason:choice?.reason||review.checks.find(r=>!r.pass).evidence};
  });
  open.forEach((f,i)=>Object.assign(f,decisions[i],{reviewer:review.reviewer,reviewRun:review.runId}));
  s.disputed=[];
}
function restore(old,current){
  // Historical drafts cannot certify a case that was not known at the time.
  for(const n of old.filter(n=>n.kind==='module')){
    const now=current.find(c=>c.id===n.id);
    if(!now)continue;
    const merged=new Map(book(n).map(r=>[r.id,r]));
    for(const r of book(now)){
      if(merged.get(r.id)?.status!=='required')merged.set(r.id,r);
    }
    if(JSON.stringify([...merged.values()])!==JSON.stringify(book(n))){
      n.casebook=structuredClone([...merged.values()]);
      n.status='PENDING';delete n.reviewResult;delete n.examined;
      delete n.tree;delete n.output;delete n.draft;delete n.feedback;delete n.error;
      const last=old.find(e=>e.kind==='integration');
      if(last){last.status='PENDING';delete last.repositoryBundle;delete last.output;delete last.proofs;}
    }
  }
}
module.exports={key,book,required,add,pending,resolve,restore};
