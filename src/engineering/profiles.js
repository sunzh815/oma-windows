'use strict';
const fs=require('node:fs'),path=require('node:path');
const {check,directory,read,write,lock}=require('../autonomy/files');
const {sha}=require('../autonomy/code');
const root=path.resolve(__dirname,'../../work/model-sources');
const urls={eci:'https://epoch.ai/data/eci_scores.csv',catalog:'https://models.dev/api.json'};
const DAY=86400000;
const number=n=>Number.isFinite(n)&&n>=0&&n<=100000000?n:undefined;
const key=s=>s.toLowerCase().replace(/[\s.]+/g,'-');
function csv(text){
  const out=[];let row=[],value='',quoted=false;
  for(let i=0;i<text.length;i++){
    const ch=text[i];
    if(ch==='"'){
      if(quoted&&text[i+1]==='"'){value+='"';i++;}
      else quoted=!quoted;
    }else if(!quoted&&(ch===','||ch==='\n')){
      row.push(value.trim());value='';
      if(ch==='\n'){out.push(row);row=[];}
    }else value+=ch;
  }
  if(value||row.length)out.push([...row,value.trim()]);
  check(!quoted,'BAD_CSV');return out;
}
function parse(kind,text){
  const rows=Object.create(null);
  if(kind==='catalog'){
    const data=JSON.parse(text);
    for(const provider of ['google','openai','anthropic']){
      for(const [id,m] of Object.entries(data[provider]?.models||{})){
        if(!/^(gpt-|gemini-|claude-)[\w.-]{1,100}$/.test(id)||m.id!==id)continue;
        rows[id]={provider,release:/^\d{4}-\d{2}-\d{2}$/.test(m.release_date)?m.release_date:undefined,
          context:number(m.limit?.context),outputLimit:number(m.limit?.output),
          usdPerMillion:{input:number(m.cost?.input),output:number(m.cost?.output)}};
      }
    }
  }else{
    const [header,...data]=csv(text);
    const duplicate=new Set();
    for(const row of data){
      const field=k=>row[header.indexOf(k)],org=field('Organization'),name=field('Model');
      if(!name||!['OpenAI','Google DeepMind','Anthropic'].includes(org))continue;
      const id=key(name);if(!/^(gpt-|gemini-|claude-)[\w.-]{1,100}$/.test(id))continue;
      const values=['eci','eci_ci_low','eci_ci_high'].map(k=>field(k)?Number(field(k)):NaN);
      const [score,lower,upper]=values;
      if(!values.every(n=>Number.isFinite(n)&&n>0&&n<500)||lower>score||score>upper)continue;
      if(rows[id])duplicate.add(id);
      rows[id]={score,lower,upper,effort:'model-level',provider:org};
    }
    for(const id of duplicate)delete rows[id];
  }
  check(Object.keys(rows).length>0,'SOURCE_SCHEMA_CHANGED');
  return rows;
}
async function download(kind){
  const r=await fetch(urls[kind],{signal:AbortSignal.timeout(15000),redirect:'error',credentials:'omit'});
  check(r.ok,'SOURCE_UNAVAILABLE');const parts=[];let size=0;
  for await(const p of r.body){
    size+=p.length;check(size<16*1024*1024,'SOURCE_TOO_LARGE');parts.push(p);
  }
  return Buffer.concat(parts).toString('utf8');
}
function create(dir,load=download){
  const file=path.join(dir,'published.json');
  let cached,stamp,pending;
  function data(){
    try{
      const time=fs.statSync(file).mtimeMs;
      if(time!==stamp){cached=read(file);stamp=time;}
    }catch{}
    return cached||{};
  }
  function profile(id){
    const d=data(),out={};
    for(const k of Object.keys(urls)){
      const source=d[k],name=k==='eci'?key(id):id;
      if(!source?.rows||!Object.hasOwn(source.rows,name))continue;
      out[k]={...source.rows[name],fetchedAt:source.at,source:urls[k],stale:Date.now()-source.at>7*DAY};
    }
    return out;
  }
  function status(){
    const d=data();
    return Object.fromEntries(Object.keys(urls).map(k=>[k,{source:urls[k],at:d[k]?.at,count:Object.keys(d[k]?.rows||{}).length,error:d[k]?.error,
      changes:d[k]?.changes||[],nextCheck:d[k]?.nextCheck}]));
  }
  async function refresh(force=false){
    if(pending)return pending;
    if(!force&&Object.keys(urls).every(k=>data()[k]?.nextCheck>Date.now()))return status();
    pending=(async()=>{
      directory(dir);const unlock=lock(path.join(dir,'refresh.lock'));if(!unlock)return status();
      try{
        const db=structuredClone(data());
        await Promise.all(Object.keys(urls).map(async kind=>{
          const last=db[kind]||{};
          if(!force&&last.nextCheck>Date.now())return;
          try{
            const text=await load(kind),rows=parse(kind,text);
            check(Object.keys(rows).length>=Object.keys(last.rows||{}).length*.6,'INCOMPLETE_SNAPSHOT');
            const changes=Object.keys(rows).flatMap(k=>{
              const prev=last.rows?.[k];
              if(!prev)return last.rows?[{id:k,change:'added'}]:[];
              if(kind==='eci'&&Math.abs(prev.score-rows[k].score)>=1)return [{id:k,change:'score',previous:prev.score,current:rows[k].score}];
              return [];
            });
            db[kind]={rows,digest:sha(text),at:Date.now(),nextCheck:Date.now()+DAY,changes:changes.slice(0,40)};
          }catch(e){db[kind]={...last,error:'REFRESH_FAILED',nextCheck:Date.now()+3600000};}
        }));
        write(file,db);stamp=undefined;return status();
      }finally{unlock();}
    })().finally(()=>pending=null);
    return pending;
  }
  return {refresh,status,profile};
}
function inventory(dir,feeds){
  const file=path.join(dir,'inventory.json');
  directory(dir);
  const unlock=lock(file+'.lock');
  try{
    const state=fs.existsSync(file)?read(file):{};
    for(const [agent,feed] of Object.entries(feeds)){
      if(!feed?.models?.length||feed.failure)continue;
      const ids=Object.fromEntries(feed.models.map(m=>[m.id,[...(m.levels||[])].sort()]));
      const last=state[agent];
      if(last&&JSON.stringify(ids)===JSON.stringify(last.ids))continue;
      const added=last?Object.keys(ids).filter(id=>!Object.hasOwn(last.ids,id)):[];
      const missing=last?Object.keys(last.ids).filter(id=>!Object.hasOwn(ids,id)):[];
      const levelChanges=last?Object.keys(ids).filter(id=>last.ids[id]&&JSON.stringify(ids[id])!==JSON.stringify(last.ids[id])):[];
      state[agent]={ids,changedAt:Date.now(),added,missing,levelChanges};
    }
    if(unlock&&JSON.stringify(state)!==(fs.existsSync(file)?fs.readFileSync(file,'utf8'):''))write(file,state);
    return state;
  }finally{unlock?.();}
}
const real=create(root);
module.exports={create,parse,inventory,...real};
