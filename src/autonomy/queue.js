'use strict';
const fs=require('node:fs'),path=require('node:path');
const {randomUUID}=require('node:crypto');
const {lock,read,write,alive,directory,check}=require('./files');
const ranks={urgent:2,normal:1,background:0};
function priority(dir,initial='normal'){
  const f=path.join(dir,'priority.json');
  if(!fs.existsSync(f))return initial;
  const v=read(f).priority;
  check(Object.hasOwn(ranks,v),'INVALID_PRIORITY');return v;
}
function set(dir,j,v){
  check(typeof v==='string'&&Object.hasOwn(ranks,v),'INVALID_PRIORITY');
  check(['QUEUED','RUNNING','PAUSED'].includes(j.status),'TERMINAL_JOB');
  write(path.join(dir,'priority.json'),{priority:v});
  return {jobId:j.jobId,priority:v};
}
function tickets(root,agent,now=Date.now()){
  const d=path.join(root,'usage','waiting',agent);
  if(!fs.existsSync(d))return [];
  const out=[];
  for(const name of fs.readdirSync(d)){
    if(!/^[a-f0-9-]{36}\.json$/.test(name))continue;
    const file=path.join(d,name);
    try{
      const t=read(file);
      if(!alive(t.pid)||now>=t.deadline){fs.unlinkSync(file);continue;}
      check(/^[a-f0-9-]{36}$/.test(t.jobId),'JOB_SCOPE');
      const p=priority(path.join(root,t.jobId),t.priority);
      // Each two minutes spent waiting adds a tier, including past urgent.
      out.push({...t,name,priority:p,score:ranks[p]+Math.floor((now-t.at)/120000)});
    }catch(e){if(e.code!=='ENOENT')throw e;}
  }
  return out.sort((a,b)=>b.score-a.score||a.at-b.at||a.name.localeCompare(b.name));
}
function view(root,client){
  const {agents}=require('./budget');
  const occupied=require('./coordination').occupied(root);
  return agents.map(agent=>{
    const q=tickets(root,agent);
    return {agent,active:occupied[agent],waiting:q.length,mine:q.flatMap((t,i)=>t.client===client?
      [{jobId:t.jobId,position:i+1,priority:t.priority,waitMs:Date.now()-t.at}]:[])};
  });
}
async function acquire(ctx,id,ensure){
  const j=ctx.job,root=ctx.root;
  const d=directory(path.join(root,'usage','waiting',id));
  const p=path.join(directory(path.join(root,'usage','active')),id+'.lock');
  const name=randomUUID()+'.json',file=path.join(d,name),at=Date.now();
  write(file,{pid:process.pid,jobId:j.jobId,client:j.client,priority:j.options.priority||'normal',deadline:j.deadline,at});
  let waiting=false;
  try{
    for(;;){
      ensure(ctx);
      const q=tickets(root,id),pos=q.findIndex(t=>t.name===name);
      if(pos===0){
        const release=lock(p);
        if(release){
          try{if(waiting)ctx.event('slot_acquired',{agent:id,waitMs:Date.now()-at});}
          catch(e){release();throw e;}
          return release;
        }
      }
      if(!waiting){waiting=true;ctx.event('slot_wait',{agent:id,position:pos+1});}
      await new Promise(r=>setTimeout(r,100));
    }
  }finally{try{fs.unlinkSync(file);}catch(e){if(e.code!=='ENOENT')throw e;}}
}
async function waitForQuota(ctx,ids,ensure){
  if(!ctx.job.options.waitForQuota)return;
  const now=Date.now();
  const at=Math.min(...ids.map(id=>{
    const q=ctx.caps.resourceUsage?.[id==='codex'?'codex':'gemini'];
    if(q?.status!=='empty')return Infinity;
    const times=(q.windows||[]).filter(w=>w.remainingPercent===0).map(w=>Date.parse(w.resetAt));
    return times.length?Math.max(...times):Date.parse(q.resetAt);
  }).filter(t=>t>now));
  if(!Number.isFinite(at)||at>=ctx.job.deadline)return;
  ctx.event('quota_wait',{until:at});
  while(Date.now()<at){ensure(ctx);await new Promise(r=>setTimeout(r,Math.min(400,at-Date.now())));}
  ensure(ctx);await ctx.refresh(true);
}
module.exports={acquire,view,priority,set,tickets,waitForQuota};
