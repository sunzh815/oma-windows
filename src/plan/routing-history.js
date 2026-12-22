'use strict';

const fs=require('node:fs');
const path=require('node:path');
const {AsyncLocalStorage}=require('node:async_hooks');
const {classify,scope:agyScope}=require('./agy-text-policy');
const {scope:codexScope}=require('./codex-text-policy');
const {resourceScore,localAdjustment,report,resources}=require('./resources');
const history=new AsyncLocalStorage();
const key=(agent,kind,model)=>JSON.stringify([agent,kind,model||'']);
const MIN_SAMPLES=3;

// At most 80 recent run files, 20 observations per task type and target.
// Keep only numerical aggregates in memory. No prompt/output or new history file.
function snapshot(store){
  const table=new Map();
  function add(k,pass,ms,win){
    let v=table.get(k);
    if(!v)table.set(k,v={samples:0,successes:0,times:[],comparisons:0,wins:0});
    if(v.samples>=20)return;
    v.samples++;
    if(typeof win==='boolean'){v.comparisons++;if(win)v.wins++;}
    if(pass){
      v.successes++;
      if(Number.isFinite(ms)&&ms>0)v.times.push(ms);
    }
  }
  try {
    const ids=store.dir?fs.readdirSync(store.dir,{withFileTypes:true})
      .filter(e=>e.isFile()&&/^[A-Za-z0-9_-]{1,128}\.json$/.test(e.name))
      .map(e=>({id:e.name.slice(0,-5),stat:fs.statSync(path.join(store.dir,e.name))}))
      .filter(f=>f.stat.size<=2*1024*1024)
      .sort((a,b)=>b.stat.mtimeMs-a.stat.mtimeMs).slice(0,80).map(f=>f.id)
      :store.listRuns().slice(-80).reverse();
    for(const id of ids){
      const run=store.getRun(id);
      if(run?.diagnostic===true||!['FAILED','SUCCEEDED'].includes(run?.status))continue;
      for(const task of run.resolvedPlan?.tasks||[]){
        if(!['owner','researcher'].includes(task.role))continue;
        const assignment=task.resolvedAssignment;
        const choice=assignment?.agy||assignment?.codex;
        const kind=choice?.kind||assignment?.routing?.kind;
        if(!kind)continue;
        const r=run.executionResult?.tasks?.find(row=>row.taskId===task.taskId);
        if(!r || r.reusedFrom || r.agentId!==assignment.resolvedAgent)continue;
        // Count a complete discussion once, not once per message. Candidate
        // wins contribute only to that model, never twice to its provider.
        const mode=run.resolvedPlan.team?.mode;
        if(mode==='discussion'&&task.taskId!=='synthesis')continue;
        if(mode==='competition'&&task.taskId==='judge')continue;
        const comparison=run.executionResult.delivery?.comparison;
        const win=mode==='competition'&&run.status==='SUCCEEDED'&&comparison?.winner&&comparison.tied===false&&
          comparison.ranking?.some(row=>row.taskId===task.taskId)?comparison.winner===task.taskId:undefined;
        const attempt=run.executionResult.delivery?.attempts?.find(a=>a.taskId===task.taskId);
        const rejected=attempt?.verdict==='NEEDS_FIX';
        if(!rejected && !['SUCCESS','TIMEOUT'].includes(r.status))continue;
        const pass=!rejected && r.status==='SUCCESS';
        if(mode!=='competition')add(key(r.agentId,kind),pass,r.durationMs);
        if(choice?.model)add(key(r.agentId,kind,choice.model),pass,r.durationMs,win);
      }
    }
  }catch{/* Missing or incomplete local telemetry cannot prevent dispatch. */}
  return table;
}
function stats(agent,kind,model){
  const v=history.getStore()?.get(key(agent,kind,model));
  if(!v||v.samples<MIN_SAMPLES)return {adjustment:0};
  const times=[...v.times].sort((a,b)=>a-b);
  const medianMs=times.length>=MIN_SAMPLES?times[Math.floor(times.length/2)]:null;
  // Smoothing limits the influence of small samples. Time is a tie-breaker.
  const score=24*((v.successes+2)/(v.samples+3)-0.75);
  const delay=medianMs===null?0:Math.min(3,medianMs/30000);
  const comparison=v.comparisons>=MIN_SAMPLES?2*(2*v.wins-v.comparisons)/(v.comparisons+2):0;
  return {samples:v.samples,successes:v.successes,medianMs,
    ...(v.comparisons?{comparisons:v.comparisons,wins:v.wins}:{}),
    adjustment:localAdjustment(Math.round(score-delay+comparison))};
}
function chooseWorker(candidates,t,policy,used){
  const {kind}=classify(t);
  return candidates.map(c=>{
    const state=policy.runtimes?.getRuntimeState?.(c.agentId);
    const busy=(state?.activeCount||0)+(state?.queued?.length||0);
    const reserved=used.get(c.agentId)||0;
    const recent=stats(c.agentId,kind);
    const catalog=c.agentId==='codex'?codexScope.getStore():c.agentId==='antigravity'?agyScope.getStore():null;
    const offline=Boolean(catalog?.failure)||['AUTH_BLOCKED','UNAVAILABLE'].includes(state?.runtimeHealth?.status)||
      state?.runtimeHealth?.circuit==='OPEN';
    const quota=report(c.agentId);
    const score=localAdjustment(recent.adjustment)+resourceScore(c.agentId)-8*busy-3*reserved-(offline?500:0);
    return {selection:c,routing:{kind,source:'auto',busy,reserved,offline,recent,quota,score}};
  }).filter(x=>!resources.getStore()||(!x.routing.offline&&x.routing.quota.status!=='empty'))
    .sort((a,b)=>{
      if(resources.getStore()){
        const backup=x=>Number(x.selection.agentId==='deepseek_harness');
        if(backup(a)!==backup(b))return backup(a)-backup(b);
      }
      return b.routing.score-a.routing.score;
    })[0];
}

module.exports={history,snapshot,stats,chooseWorker,MIN_SAMPLES};
