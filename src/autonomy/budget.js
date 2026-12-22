'use strict';
const path=require('node:path'),fs=require('node:fs');
const {write,read,lock,directory,check}=require('./files');
const settings=require('../../config/workflow.json');
const agents=['codex','antigravity','deepseek_harness'];
const pool=id=>id==='antigravity'?'gemini':id==='codex'?'codex':'deepseek';
const hour=3600000;
function forecast(now,w,series){
  const resets=Date.parse(w.resetAt);
  if(!Number.isFinite(resets)||resets<=now)return {};
  const same=series.filter(r=>r.end===w.resetAt&&r.window===w.window&&r.at<=now&&r.at>=now-24*hour);
  const first=same[0],elapsed=now-first?.at;
  const result={hoursUntilReset:Math.round((resets-now)/36000)/100};
  if(elapsed>=hour&&same.length>=2&&first.pct>w.remainingPercent&&
     same.every((r,i)=>!i||r.pct<=same[i-1].pct)&&same.at(-1).pct>=w.remainingPercent){
    const rate=(first.pct-w.remainingPercent)*hour/elapsed;
    const left=w.remainingPercent/rate;
    result.estimatedHoursLeft=Math.round(left*10)/10;
    result.atRisk=now+left*hour<resets;
  }
  return result;
}
function observe(budget,root){
  if(!root)return budget;
  const dir=directory(path.join(root,'usage'));
  const release=lock(path.join(dir,'samples.lock'));
  const file=path.join(dir,'samples.json');
  try{
    const table=fs.existsSync(file)?read(file):{};
    for(const name of ['gemini','codex','thirdParty']){
      const r=budget[name],now=Date.parse(r?.observedAt);
      if(!r?.windows?.length||!Number.isFinite(now))continue;
      const series=table[name]||[];
      r.windows=r.windows.map(w=>{
        const f=forecast(now,w,series);
        if(!series.some(s=>s.window===w.window&&s.end===w.resetAt&&now-s.at<300000))
          series.push({at:now,end:w.resetAt,window:w.window,pct:w.remainingPercent});
        return {...w,...f};
      });
      table[name]=series.filter(s=>s.at>=now-24*hour).slice(-900);
    }
    if(release)write(file,table);
    return budget;
  }finally{release?.();}
}
// Only the limiting quota window can justify using expiring quota.
function bonus(r){
  if(!r||r.status!=='available')return 0;
  if(r.windows?.some(w=>w.atRisk))return -7;
  const limiting=r.windows?.filter(w=>w.remainingPercent===r.remainingPercent)||[];
  if(limiting.length&&limiting.every(w=>w.hoursUntilReset>0&&w.hoursUntilReset<=12))return 6;
  return 0;
}
function dayKey(now=new Date()){
  return [now.getFullYear(),now.getMonth()+1,now.getDate()].join('-');
}
function reserve(root,id,limit=settings.deepseekDailyLimit){
  if(id!=='deepseek_harness')return;
  check(Number.isInteger(limit)&&limit>=0&&limit<=100,'INVALID_DAILY_CAP');
  const dir=directory(path.join(root,'usage',dayKey()));
  // A slot is reserved before dispatch, even when the provider later times out.
  for(let n=0;n<limit;n++){
    try{fs.writeFileSync(path.join(dir,n+'.slot'),String(Date.now()),{flag:'wx'});return;}
    catch(e){if(e.code!=='EEXIST')throw e;}
  }
  throw Object.assign(Error('DAILY_CAP'),{code:'DAILY_CAP'});
}
function spent(root){
  const dir=path.join(root,'usage',dayKey());
  return fs.existsSync(dir)?fs.readdirSync(dir).filter(x=>/^\d+\.slot$/.test(x)).length:0;
}
function routes(c,options={},loads={},excluded=[],reliability={}){
  const order=agents.map(id=>{
    const q=c.resourceUsage?.[pool(id)]||{status:'unknown'};
    const worker=c.agents?.find(a=>a.agentId===id);
    const models=id==='codex'?c.codexTextRouting?.models:id==='antigravity'?c.agyTextRouting?.models:null;
    const unavailable=!worker?.runtimeAvailable||worker.runtimeHealth?.circuit==='OPEN'||
      (id!=='deepseek_harness'&&!models?.length)||q.status==='empty';
    const busy=(loads[id]||0)+(worker?.runtimeQueue?.activeCount||0);
    const score=(q.remainingPercent??25)/25+bonus(q)-(reliability[id]?.penalty||0)-busy*9-(q.status==='low'?30:0);
    return {id,score,unavailable,busy,state:q.status,resetBonus:bonus(q)};
  }).filter(r=>!r.unavailable&&!excluded.includes(r.id)&&
    (r.id!=='deepseek_harness'||options.allowDeepSeek!==false));
  const tier=id=>id==='deepseek_harness'?2:0;
  return order.sort((a,b)=>tier(a.id)-tier(b.id)||b.score-a.score);
}
function parallel(c,limit){
  const count=routes(c,{allowDeepSeek:false}).filter(r=>r.state!=='low'&&!r.busy&&r.resetBonus>=0).length;
  return Math.max(1,Math.min(limit,count));
}
module.exports={forecast,observe,bonus,dayKey,reserve,spent,routes,parallel,settings,agents};
