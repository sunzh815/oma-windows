'use strict';
const fs=require('node:fs'),path=require('node:path');
const {read:load,write,check,lock,directory}=require('./files');
const days=86400000;
function features(s){
  const raw=s.normalize('NFKC').toLowerCase();
  const t=raw+' '+raw.replace(/验收|\breview\b|\bpass\b|评审/g,' verification ')
    .replace(/资源|余额|额度|配额|quota/g,' quota ').replace(/故障|错误|失败|报错|error/g,' failure ')
    .replace(/返工|修订|修复|修正/g,' repair ').replace(/选模|模型|model/g,' model ');
  const tokens=t.match(/[a-z0-9_]{2,}|[\u3400-\u9fff]+/g)||[];
  return new Set(tokens.flatMap(k=>/^[a-z0-9]/.test(k)?[k]:Array.from(k.slice(1),(_,i)=>k.slice(i,i+2))));
}
function indexFor({folder,all,read,save,note,safeText}){
  const file=path.join(folder,'index.json');
  const metadata=()=>fs.existsSync(file)?load(file):{};
  function state(entries,meta){
    const counts=new Map();
    const rows=entries.map(r=>{
      const info=meta[r.id]||{},topic=info.topic||null;
      const stale=Date.now()-Date.parse(info.confirmedAt||r.createdAt)>(info.ttlDays||90)*days;
      const status=info.replacedBy?'superseded':info.archived?'archived':stale?'stale':'active';
      if(topic&&status==='active')counts.set(topic,(counts.get(topic)||0)+1);
      return {...r,topic,status,kind:info.kind||'note',replacedBy:info.replacedBy};
    });
    return rows.map(r=>r.status==='active'&&counts.get(r.topic)>1?{...r,status:'conflict'}:r);
  }
  function inspect(){return state(all(),metadata());}
  function recall(query,limit=3){
    check(typeof query==='string'&&query.trim()&&Number.isInteger(limit)&&limit>=1&&limit<=6,'INVALID_QUERY');
    const q=features(query);
    return inspect().filter(r=>r.status==='active').map(r=>{
      const f=features((r.topic||'')+' '+r.text);
      const overlap=[...q].filter(w=>f.has(w));
      return {...r,matches:overlap,score:overlap.reduce((s,w)=>s+(w==='pass'?12:w.length>=4?3:1),0)/Math.sqrt(1+f.size)};
    }).filter(r=>r.matches.some(w=>w.length>=4&&!['verification','model','quota','failure','repair'].includes(w))||r.matches.length>=2)
      .sort((a,b)=>b.score-a.score||b.createdAt.localeCompare(a.createdAt)).slice(0,limit);
  }
  function mutate(args){
    directory(folder);
    const unlock=lock(file+'.lock');check(unlock,'MEMORY_BUSY');
    try{
      const meta=metadata();
      if(['archive','confirm'].includes(args.action)){
        const id=read(args.id).id;
        const item=meta[id]||{};
        check(!item.replacedBy,'ALREADY_SUPERSEDED');
        meta[id]={...item,archived:args.action==='archive',confirmedAt:new Date().toISOString()};
        write(file,meta);return state(all(),meta).find(r=>r.id===id);
      }
      const topic=args.topic===undefined?null:safeText(args.topic).toLowerCase();
      check(!topic||topic.length<=90,'INVALID_TOPIC');
      const kind=args.kind||'note';
      check(['note','decision','failure','handoff'].includes(kind),'INVALID_NOTE_KIND');
      const ttlDays=args.ttlDays??90;
      check(Number.isInteger(ttlDays)&&ttlDays>0&&ttlDays<=3650,'INVALID_MEMORY_LIFETIME');
      const row=note('coordinator'+(topic?'/'+kind+'/'+topic:''),args.text);
      const prev=args.supersedes||[];
      check(Array.isArray(prev)&&prev.length<=12,'INVALID_PREDECESSORS');
      prev.forEach(id=>{
        read(id);
        check(topic&&id!==row.id&&meta[id]?.topic===topic&&!meta[id].replacedBy,'DIFFERENT_TOPIC');
        meta[id].replacedBy=row.id;
      });
      check(!meta[row.id]?.replacedBy,'ALREADY_SUPERSEDED');
      meta[row.id]={topic,kind,ttlDays,confirmedAt:new Date().toISOString()};
      write(file,meta);save(row);
      return state(all(),meta).find(r=>r.id===row.id);
    }finally{unlock();}
  }
  function remove(ids){
    const unlock=lock(file+'.lock');check(unlock,'MEMORY_BUSY');
    try{
      const meta=metadata();
      for(const id of ids)delete meta[id];
      write(file,meta);
      for(const id of ids)fs.unlinkSync(path.join(folder,id+'.json'));
    }finally{unlock();}
  }
  return {inspect,recall,mutate,remove};
}
module.exports={indexFor,features};
