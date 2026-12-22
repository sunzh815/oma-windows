'use strict';
const {AsyncLocalStorage}=require('node:async_hooks');
const evidence=require('../../config/model-evidence.json');
const resources=new AsyncLocalStorage();
const reserve=10;
function pool(agent,model){
  if(agent==='codex')return 'codex';
  if(agent==='antigravity')return model&&!model.startsWith('gemini-')?'thirdParty':'gemini';
  return 'deepseek';
}
function profile(id){
  const item=Object.hasOwn(evidence.models,id)?evidence.models[id]:null;
  return item?{...item,asOf:evidence.asOf,sources:item.sources.map(key=>evidence.refs[key])}:{status:'unrated'};
}
function report(agent,model){
  const bucket=pool(agent,model);
  return {pool:bucket,...(resources.getStore()?.[bucket]||{status:'unknown'})};
}
function profileScore(agent,model,kind){
  if(!resources.getStore())return 0;
  const {remainingPercent,status,pool:name}=report(agent,model);
  if(status==='empty')return -1000;
  const entry=profile(model);
  const eci=require('../engineering/profiles').profile(model).eci;
  // Use public, model-level aggregate evidence only as a tie-breaker for analysis.
  const calibration=eci&&!eci.stale&&['reasoning','general','engineeringReview'].includes(kind)?
    Math.max(-2,Math.min(2,(eci.score-165)/4)):0;
  const bonus=(entry.prefer?.includes(kind)?36:0)+calibration;
  return bonus-(name==='thirdParty'?48:0)-(remainingPercent<=reserve?75:0);
}
function resourceScore(agent){
  if(!resources.getStore())return 0;
  if(agent==='deepseek_harness')return -200;
  const r=report(agent);
  if(r.status==='empty')return -1000;
  if(r.status==='unknown')return -4;
  return r.remainingPercent<=reserve?-45:Math.round(r.remainingPercent/35)+require('../autonomy/budget').bonus(r);
}
function publicSelection(agent,model,kind,fixed){
  if(!resources.getStore())return {};
  const quota=report(agent,model);
  const p=profile(model);
  return {quotaPool:quota.pool,quotaState:quota.status,
    publicEvidence:{asOf:p.asOf,matched:!fixed&&Boolean(p.prefer?.includes(kind)),status:p.status||'documented',sources:p.sources||[]}};
}
function localAdjustment(value){return resources.getStore()?Math.max(-3,Math.min(3,value)):value;}
module.exports={resources,profile,report,profileScore,resourceScore,publicSelection,localAdjustment,reserve};
