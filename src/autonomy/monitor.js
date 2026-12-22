'use strict';
const {check}=require('./files');
const {sha}=require('./code');
function pair(model,thoughtLevel){
  return {model:model||null,thoughtLevel:thoughtLevel||null};
}
function observe(attempt,result){
  const cx=attempt.agent==='codex',agy=attempt.agent==='antigravity';
  const record=cx?result.codex:agy?result.agy:null;
  const planned=pair(attempt.model==='default'?null:attempt.model,attempt.level);
  const assigned=record?pair(record.model,record.thoughtLevel):null;
  const launched=cx&&record?.launched?pair(record.launched.model,record.launched.thoughtLevel):null;
  const confirmed=agy&&record?.confirmed?pair(record.confirmed.model,record.confirmed.thoughtLevel):null;
  const conflicts=[];
  for(const [tier,row] of Object.entries({assigned,launched,confirmed})){
    if(!row)continue;
    for(const field of ['model','thoughtLevel']){
      if(planned[field]&&row[field]&&row[field]!==planned[field])conflicts.push(tier+'.'+field);
    }
  }
  const observed=confirmed||launched;
  const complete=!!(observed?.model&&(!planned.thoughtLevel||observed.thoughtLevel));
  const state=conflicts.length?'mismatch':!complete?'unknown':confirmed?'confirmed':'launched';
  return {planned,assigned,launched,confirmed,state,conflicts};
}
function verify(ctx,attempt,r){
  const result=observe(attempt,r);
  attempt.modelEvidence=result;
  const policy=ctx.job.options.modelEvidence||'report';
  if(result.state==='mismatch')ctx.event('model_mismatch',{step:attempt.step,agent:attempt.agent,conflicts:result.conflicts});
  check(result.state!=='mismatch','MODEL_MISMATCH');
  if(policy!=='report')check(result.state==='confirmed'||policy==='observed'&&result.state==='launched','MODEL_UNVERIFIED');
}
function progress(ctx,a,run){
  const p=run.agyProgress?.find(t=>t.taskId==='answer');
  if(!p)return;
  const values={};
  for(const k of ['elapsedMs','progressEvents','idleForMs','remainingMs','extendedByMs','hardMs','repeatEvents','ignoredRepeats']){
    if(Number.isFinite(p[k])&&p[k]>=0)values[k]=Math.round(p[k]);
  }
  const now=Date.now(),state=p.repeatEvents>=2?'repeating':p.idleForMs>=30000?'idle':p.progressEvents?'active':'waiting';
  if(a.progress?.state===state&&now-a.progress.at<2500)return;
  a.progress={...values,state,at:now};
  if(state==='repeating'&&!a.warned){a.warned=true;ctx.event('repeated_progress',{step:a.step,agent:a.agent});}
  else ctx.save();
}
// Revisions must make progress. Never pass an earlier rejected body to the reviewer again.
function checkDraft(ctx,s){
  if(!s.draft||!s.repairs)return;
  const digest=sha(s.draft.trim().replaceAll('\r\n','\n'));
  if(!s.rejectedHashes?.includes(digest))return;
  ctx.event('revision_loop',{step:s.id,agent:s.owner,repairs:s.repairs});
  check(false,'REVISION_LOOP');
}
function reject(s){
  if(s.draft)(s.rejectedHashes??=[]).push(sha(s.draft.trim().replaceAll('\r\n','\n')));
}
module.exports={observe,verify,progress,checkDraft,reject};
