'use strict';
const {check,keys}=require('../autonomy/files');
const {metrics}=require('./metrics');
const code=require('../autonomy/code');
const fs=require('node:fs');
function history(jobs){
  const rows=jobs.filter(j=>j.status==='FAILED'||j.status==='SUCCEEDED').slice(0,50);
  const failures=new Map(),delays=[];
  const stats=metrics(rows);
  for(const j of rows){
    const key=j.error;
    if(key)failures.set(key,(failures.get(key)||0)+1);
    if(j.status==='SUCCEEDED')delays.push(j.updatedAt-j.createdAt);
  }
  delays.sort((a,b)=>a-b);
  return {jobs:rows.length,completed:stats.succeeded,medianMs:delays.length?delays[Math.floor(delays.length/2)]:null,
    confirmedCounterexamples:stats.confirmed,unresolved:stats.unresolved,
    commonFailures:[...failures].map(([error,count])=>({error,count})).sort((a,b)=>b.count-a.count).slice(0,8),
    suggestions:[...stats.suggestions,...(stats.unresolved?['先裁决未决反例，再申请验收。']:[]),
      ...(failures.has('REVIEW_BUDGET_RESERVED')?['减少可选讨论，预留独立复审。']:[])]};
}
// A small, reversible reliability adjustment. Never overrides a fixed route, quota or reserve tier.
function penalties(jobs,kind){
  const out={};
  for(const agent of ['codex','antigravity']){
    const calls=jobs.filter(j=>j.intent?.kind===kind&&['FAILED','SUCCEEDED'].includes(j.status))
      .flatMap(j=>[...j.calls].reverse()).filter(c=>c.agent===agent&&c.purpose==='work'&&
        (c.status==='SUCCEEDED'||c.status==='FAILED'&&/TIMEOUT|QUOTA|RATE_LIMIT|UNAVAILABLE/.test(c.error))).slice(0,12);
    const failed=calls.filter(c=>c.status==='FAILED').length;
    if(calls.length>=5&&failed>=3&&failed*2>=calls.length)out[agent]={samples:calls.length,failures:failed,penalty:2};
  }
  return out;
}
function fingerprint(j){
  const o=j.options;
  return code.sha(JSON.stringify([o.goal,o.criteria,o.maxCalls,o.timeoutMs,o.maxChars,
    j.baseCommit,o.code,o.repository?.changes.map(({path,goal,tests})=>({path,goal,tests})),o.repository?.integration,
    o.repository?.support,o.steps?.map(({id,goal,needs,code})=>({id,goal,needs,code})),
    j.notes?.map(r=>[r.id,r.text]),j.skills?.map(r=>[r.id,r.instructions])]));
}
async function evaluate(action,jobs,spec={}){
  if(action==='lessons'){keys(spec,[]);return history(jobs);}
  keys(spec,['jobIds','holdout']);
  const ids=spec.jobIds;
  check(Array.isArray(ids)&&ids.length>=2&&ids.length<=8&&new Set(ids).size===ids.length,'COMPARISON_SIZE');
  const selected=ids.map(id=>jobs.find(j=>j.jobId===id));
  check(selected.every(j=>j&&['SUCCEEDED','FAILED'].includes(j.status)),'COMPARISON_SCOPE');
  check(selected.every(j=>!j.revision)&&new Set(selected.map(fingerprint)).size===1,'DIFFERENT_TASKS');
  if(spec.holdout!==undefined){
    check(selected.every(j=>j.options.code),'SOLO_MODULE_REQUIRED');
    code.validate({file:'check.js',tests:spec.holdout});
    const known=new Set(selected[0].options.code.tests.map(t=>JSON.stringify(t.args)));
    for(const t of spec.holdout){
      const key=JSON.stringify(t.args);
      check(!known.has(key),'NOT_HIDDEN');known.add(key);
    }
  }
  const results=[];
  for(const j of selected){
    const m=metrics([j]),ok=j.status==='SUCCEEDED';
    let holdout;
    if(ok){
      require('../autonomy/engine').verify(j.nodes);
      if(j.bundle)check(code.sha(fs.readFileSync(j.bundle.path))===j.bundle.sha256,'ARTIFACT_DRIFT');
      if(spec.holdout){
        const module=j.nodes.find(s=>s.kind==='judge')||j.nodes.find(s=>s.artifact);
        check(module?.artifact,'MISSING_ARTIFACT');
        const src=fs.readFileSync(module.artifact.path,'utf8');
        check(code.sha(src)===module.artifact.sha256,'ARTIFACT_DRIFT');
        const run=await code.run(src,spec.holdout);
        holdout={passed:run.passed,correct:run.results?.filter(t=>t.passed).length??0,total:spec.holdout.length};
      }
    }
    results.push({jobId:j.jobId,mode:j.options.mode,status:j.status,elapsedMs:j.updatedAt-j.createdAt,calls:m.calls,
      repairs:m.repairs,models:m.models.map(x=>x.model),unpricedCalls:m.unpricedCalls,referenceUsd:m.partialListPriceUsd,
      holdout,verified:holdout?.passed??(ok?null:false)});
  }
  return {task:fingerprint(selected[0]),results,verifiedResults:results.filter(r=>r.verified===true).length,
    note:'Completed workflows alone do not establish correctness. No automatic model ranking.'};
}
module.exports={evaluate,penalties,history};
