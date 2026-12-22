'use strict';
const {spawn,execFile}=require('node:child_process');
const {promisify}=require('node:util');
const readline=require('node:readline');
const {resolveExecutable}=require('../agents/integrations/codex/adapter');
const {getAcpRuntimeIdentity,TEXT_PROFILE}=require('../agents/integrations/antigravity/acp-adapter');
const {reserve}=require('../plan/resources');

function window(name,pct,date){
  if(!Number.isFinite(pct)||pct<0||pct>100)return;
  const ts=typeof date==='number'?date*1000:Date.parse(date);
  if(Number.isFinite(ts)&&ts<=Date.now())return;
  return {window:name,remainingPercent:pct===0?0:Math.max(.01,Math.floor(pct*100)/100),
    resetAt:Number.isFinite(ts)&&ts<8.64e15?new Date(ts).toISOString():null};
}
function summarize(rows,denied=false){
  const windows=rows.filter(Boolean);
  if(!windows.length&&!denied)return {status:'unknown'};
  const remainingPercent=denied?0:Math.min(...windows.map(w=>w.remainingPercent));
  return {status:remainingPercent===0?'empty':remainingPercent<=reserve?'low':'available',
    remainingPercent,windows,observedAt:new Date().toISOString()};
}
function codexUsage(payload){
  const data=payload?.rateLimitsByLimitId?.codex||payload?.rateLimits;
  return summarize([data?.primary,data?.secondary].map(w=>Number.isFinite(w?.usedPercent)?
    window(String(w.windowDurationMins||0)+'m',100-w.usedPercent,w.resetsAt):null),payload?.ordinaryUsageAllowed===false);
}
function agyUsage(raw){
  const pools={gemini:[],thirdParty:[]};
  for(const group of raw?.command?.data?.groups||[]){
    for(const b of group.buckets||[]){
      const match=/^(gemini|3p)-(5h|weekly|daily|monthly)$/.exec(b.id);
      if(!match||!Number.isFinite(b.remaining_fraction))continue;
      pools[match[1]==='gemini'?'gemini':'thirdParty'].push(window(match[2],100*b.remaining_fraction,b.reset_time));
    }
  }
  return {gemini:summarize(pools.gemini),thirdParty:summarize(pools.thirdParty)};
}
// Never write the account payload, identity or credits to a log or run record.
function readCodex(adapter){
  return new Promise((resolve,reject)=>{
    const binary=resolveExecutable(adapter.executable,adapter.env);
    const child=spawn(binary,['app-server','--listen','stdio://'],{env:adapter.env,windowsHide:true,stdio:['pipe','pipe','ignore']});
    const lines=readline.createInterface({input:child.stdout});
    let closed=false,kill;
    const timer=setTimeout(()=>finish(),12000);
    function finish(value){
      if(closed)return;
      closed=true;clearTimeout(timer);lines.close();child.stdin.end();
      if(child.exitCode===null)kill=setTimeout(()=>child.kill(),1300).unref();
      if(value)resolve(value);else reject(Error('CODEX_USAGE_UNAVAILABLE'));
    }
    const send=m=>child.stdin.write(JSON.stringify(m)+'\n');
    child.on('error',()=>finish());
    child.stdin.on('error',()=>finish());
    child.once('close',()=>{finish();clearTimeout(kill);});
    lines.on('line',line=>{
      if(closed)return;
      let m;try{m=JSON.parse(line);}catch{return finish();}
      if(m?.method)return;
      if(m?.id===1&&m.result){send({method:'initialized'});send({id:2,method:'account/rateLimits/read',params:{}});}
      else if(m?.id===2&&m.result)finish(codexUsage(m.result));
      else if(m?.error)finish();
    });
    send({id:1,method:'initialize',params:{clientInfo:{name:'oma_usage',title:'OMA',version:'1.0.0'}}});
  });
}
async function readAgy(){
  const {executable}=getAcpRuntimeIdentity({profile:TEXT_PROFILE.scope.profile});
  const {stdout}=await promisify(execFile)(executable,['usage','--json'],{
    windowsHide:true,timeout:18000,maxBuffer:256*1024,env:{...process.env,AGY_CLI_DISABLE_AUTO_UPDATE:'true'}
  });
  return agyUsage(JSON.parse(stdout));
}
function cache(probe){
  let at=0,value,pending;
  return async(refresh=false)=>{
    if(!refresh&&value&&Date.now()<at)return value;
    if(!pending)pending=Promise.resolve().then(probe).then(data=>{
      const dates=Object.values(data).flatMap(d=>(d.windows||[]).map(w=>Date.parse(w.resetAt))).filter(Number.isFinite);
      at=Math.min(Date.now()+60000,...dates);value=data;return data;
    }).catch(()=>{at=0;value=null;return {};}).finally(()=>{pending=null;});
    return pending;
  };
}
function makeUsage(codex,agyEnabled,registry){
  const cx=cache(async()=>({codex:await readCodex(codex)}));
  const ag=cache(async()=>{
    if(registry.getRuntimeState?.('antigravity')?.activeCount)throw Error('AGY_BUSY');
    return readAgy();
  });
  return async({refresh=false,needCodex=true,needAgy=true}={})=>{
    const [a,c]=await Promise.all([agyEnabled&&needAgy?ag(refresh):{},codex&&needCodex?cx(refresh):{}]);
    return {codex:{status:'unknown'},gemini:{status:'unknown'},thirdParty:{status:'unknown'},
      deepseek:{status:'unknown',policy:'reserve'},...a,...c};
  };
}
module.exports={makeUsage,codexUsage,agyUsage,cache};
