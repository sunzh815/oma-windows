'use strict';
const {features}=require('../autonomy/memory');
const {sha}=require('../autonomy/code');
const bytes=x=>Buffer.byteLength(JSON.stringify(x));
function shorten(raw,limit,q){
  if(bytes(raw)<=limit)return raw;
  const snippets=raw.split(/(?<=[。！？.!?\n])/u).flatMap(s=>s.match(/[\s\S]{1,220}/gu)||[]);
  const ranked=snippets.map((t,i)=>{
    const f=features(t);
    const score=[...q].filter(w=>f.has(w)).length+(i===0||i===snippets.length-1?1:0);
    return {t,i,score};
  }).sort((a,b)=>b.score-a.score||a.i-b.i);
  const selected=[];let n=24;
  for(const r of ranked){
    if(n+bytes(r.t)+4<=limit){n+=bytes(r.t)+4;selected.push(r);}
  }
  if(!selected.length){
    let preview='';for(const c of raw){if(bytes(preview+c)>limit-16)break;preview+=c;}
    return preview+'…';
  }
  return selected.sort((a,b)=>a.i-b.i).map(r=>r.t).join('…')+'…';
}
function material(ctx,s){
  const {job}=ctx,limit=job.options.contextBytes||12000;
  const q=features(s.goal);
  const candidates=s.needs.map(id=>{
    const n=job.nodes.find(t=>t.id===id);
    return {kind:'upstream',id,output:n.output};
  });
  const board=require('../autonomy/board').capture(ctx,s);
  if(board){
    for(const r of [...board.updates].reverse())candidates.push({kind:'notes',id:'board-'+r.id,output:r.text});
    for(const row of board.peers)candidates.push({kind:'notes',id:'state-'+row.id,output:JSON.stringify(row)});
  }
  for(const skill of job.skills||[])candidates.push({kind:'skills',id:skill.id,output:skill.instructions});
  for(const note of job.notes)candidates.push({kind:'notes',id:note.id,output:note.text});
  const before=bytes(candidates),seen=new Map(),out={notes:[],skills:[],upstream:[]},omitted=[];
  for(const [i,c] of candidates.entries()){
    const category=out[c.kind],digest=sha(c.output.trim());
    const remaining=limit-bytes(out);
    const item={id:c.id};
    if(seen.has(digest))item.sameAs=seen.get(digest);
    else{
      const share=Math.max(0,Math.floor(remaining/(candidates.length-i))-85);
      const value=shorten(c.output,share,q);
      item[c.kind==='upstream'?'output':'text']=value;
      if(value!==c.output)item.excerpt=true;
    }
    category.push(item);
    if(bytes(out)>limit){category.pop();omitted.push(c.id);}
    else if(!item.sameAs)seen.set(digest,c.id);
  }
  s.context={beforeBytes:before,sentBytes:bytes(out),omitted,duplicateCount:Object.values(out).flat().filter(r=>r.sameAs).length,
    excerpts:Object.values(out).flat().filter(r=>r.excerpt).map(r=>r.id)};
  return out;
}
module.exports={material,shorten};
