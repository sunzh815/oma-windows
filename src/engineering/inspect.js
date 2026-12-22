'use strict';
// Only inspect committed text under approved OMA paths. No recursive file search outside this project.
const {location,git}=require('./repository');
const {sha}=require('../autonomy/code');
const {check,text,keys}=require('../autonomy/files');
const fs=require('node:fs'),path=require('node:path');
const root=path.resolve(__dirname,'../..');
const aliases=[[/超时|续时|进度/,['progress','timeout','deadline']],[/模型|选模|路由/,['routing','model','policy']],
  [/派发|调度|交接/,['dispatch','coordination','budget']],[/反例|返工|验收/,['cases','review','engineering','verified']],
  [/额度|用量/,['usage','budget','resources']],[/记忆/,['memory']],[/协商|提问/,['consult']]];
function inspect(action,spec={}){
  keys(spec,action==='locate'?['goal']:[]);
  const goal=action==='locate'?text(spec.goal,500):'';
  const repo=location(),baseCommit=git(repo,['rev-parse','--verify','HEAD^{commit}']).trim();
  const entries=git(repo,['ls-tree','-r','-l',baseCommit,'--','src','tests','scripts','config','examples']).split('\n');
  const blobs=new Map();
  for(const line of entries){
    const m=line.match(/^100(?:644|755) blob ([a-f0-9]+)\s+(\d+)\t([\w./-]+)$/);
    if(m&&Number(m[2])<=131072&&/\.(c?js|json)$/.test(m[3])&&!m[3].includes('node_modules/'))blobs.set(m[3],{id:m[1],size:Number(m[2])});
  }
  check(blobs.size<=2500,'TREE_TOO_LARGE');
  const files=[...blobs.keys()].filter(f=>/^(src|tests|scripts)\/.*\.c?js$/.test(f));
  if(action==='versions'){
    const items=[];
    for(const dir of ['src/autonomy','src/engineering','src/mcp','src/plan','src/execution','scripts','examples','config','src/agents/integrations/antigravity']){
      if(!fs.existsSync(path.join(root,dir)))continue;
      for(const name of fs.readdirSync(path.join(root,dir)).sort()){
        const f=dir+'/'+name;
        if(!/^[\w.-]+\.c?js$/.test(name)&&!/^examples\/[\w-]+\.json$|^config\/(workflow|model-evidence)\.json$/.test(f))continue;
        if(!fs.lstatSync(path.join(root,f)).isFile())continue;
        const data=fs.readFileSync(path.join(root,f),'utf8').replaceAll('\r\n','\n');
        const local=sha(data),id=blobs.get(f)?.id;
        const raw=Buffer.from(data);
        const gitHash=require('node:crypto').createHash(baseCommit.length===40?'sha1':'sha256').update('blob '+raw.length+'\0').update(raw).digest('hex');
        items.push({path:f,sha256:local,status:!id?'localOnly':id===gitHash?'same':'changed'});
      }
    }
    return {baseCommit,deployment:require('./deployment').status(baseCommit,true),scope:'local runtime modules vs configured local Git HEAD',tracked:items.length,
      digest:sha(JSON.stringify(items.map(r=>[r.path,r.sha256]))),differences:items.filter(r=>r.status!=='same')};
  }
  const terms=new Set((goal.toLowerCase().match(/[a-z][\w-]{2,60}/g)||[]).slice(0,20));
  for(const [pattern,words] of aliases)if(pattern.test(goal))for(const term of words)terms.add(term);
  const related=new Map(),matches=[];
  const add=(k,f)=>{if(!related.has(k))related.set(k,new Set());related.get(k).add(f);};
  const sources=files.filter(f=>blobs.get(f).size<=65536);
  check(sources.reduce((n,f)=>n+blobs.get(f).size,0)<=8000000,'TREE_TOO_LARGE');
  for(let i=0;i<sources.length;i+=24){
    const chunk=sources.slice(i,i+24);
    const raw=git(repo,['cat-file','--batch'],{input:chunk.map(f=>blobs.get(f).id+'\n').join(''),encoding:null});
    let off=0;
    for(const f of chunk){
      const info=blobs.get(f),end=raw.indexOf(10,off);
      check(end>=0&&raw.toString('ascii',off,end)===info.id+' blob '+info.size,'BLOB_MISMATCH');
      const src=raw.toString('utf8',end+1,end+1+info.size);off=end+2+info.size;
      for(const m of src.matchAll(/\brequire\(['"](\.[\w./-]+)['"]\)/g)){
        const p=path.posix.join(path.posix.dirname(f),m[1]);
        for(const x of [p,p+'.js',p+'.cjs',p+'/index.js'])if(blobs.has(x))add(x,f);
      }
      if(!f.startsWith('src/'))continue;
      const hit=[...terms].filter(t=>f.toLowerCase().includes(t)||src.toLowerCase().includes(t));
      const score=hit.reduce((a,t)=>a+(f.toLowerCase().includes(t)?10:1),0);
      if(score)matches.push({path:f,score,matched:hit});
    }
  }
  return {baseCommit,scanned:sources.length,candidates:matches.sort((a,b)=>b.score-a.score||a.path.localeCompare(b.path)).slice(0,8).map(r=>({
    ...r,importedBy:[...(related.get(r.path)||[])].slice(0,16),withinEditSize:blobs.get(r.path).size<=24576}))};
}
module.exports={inspect};
