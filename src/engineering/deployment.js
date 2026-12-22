'use strict';
const fs=require('node:fs'),path=require('node:path');
const {createHash}=require('node:crypto');
const {check,read,write,lock,alive,directory}=require('../autonomy/files');
const here=path.resolve(__dirname,'../..');
const config=path.join(here,'work/project-memory/sources.json');
const sessions=path.join(here,'work/run-store/workflows/clients');
const readConfig=()=>fs.existsSync(config)?read(config):{};
const hash=s=>createHash('sha256').update(s).digest('hex');
// Hash executable project sources, never credentials, installed packages, logs or task data.
function inventory(root){
  const rows={};
  function scan(dir){
    if(!fs.existsSync(path.join(root,dir)))return;
    for(const ent of fs.readdirSync(path.join(root,dir),{withFileTypes:true})){
      const f=dir+'/'+ent.name;
      if(ent.name==='node_modules'||ent.name.startsWith('.'))continue;
      if(ent.isDirectory()){if(dir.startsWith('src'))scan(f);continue;}
      if(!(/\.(?:c?js|mjs)$/.test(f)&&!f.endsWith('.test.cjs')||
        /^config\/(?:workflow|model-evidence|agy-text-routing|project-tests)\.json$/.test(f)||
        /^src\/autonomy\/runtime\/package(-lock)?\.json$/.test(f)))continue;
      check(ent.isFile(),'INVALID_RUNTIME_FILE');
      rows[f]=hash(fs.readFileSync(path.join(root,f),'utf8').replaceAll('\r\n','\n'));
    }
  }
  for(const d of ['src','scripts','config'])scan(d);
  const files=Object.keys(rows).sort();
  return {rows,digest:hash(JSON.stringify(files.map(f=>[f,rows[f]])))};
}
const loaded=inventory(here).digest,startedAt=Date.now();
function compare(active,disk,expected,head,pin){
  const issues=[];
  if(active!==disk)issues.push('RECONNECT');
  if(expected&&expected!==disk)issues.push('RUNTIME_DRIFT');
  if(pin&&head&&pin!==head)issues.push('SOURCE_MOVED');
  return {loadedDigest:active,diskDigest:disk,expectedDigest:expected,verifiedCommit:pin,
    state:issues.length?'drift':pin&&expected?(head?'verified':'runtime_matched'):'unbound',issues};
}
function register(root,client){
  if(path.resolve(root,'clients')!==sessions)return;
  const file=path.join(directory(sessions),process.pid+'.json');
  if(!fs.existsSync(file)||read(file).startedAt!==startedAt){
    write(file,{client,pid:process.pid,startedAt,loadedDigest:loaded});
    process.once('exit',()=>{try{fs.unlinkSync(file);}catch{}});
  }
}
function status(head,includeClients=false){
  const disk=inventory(here).digest,c=readConfig();
  const result=compare(loaded,disk,c.runtimeDigest,head,c.verifiedCommit);
  if(includeClients){
    result.clients=[];
    if(fs.existsSync(sessions))for(const name of fs.readdirSync(sessions)){
      if(!/^\d+\.json$/.test(name))continue;
      try{
        const s=read(path.join(sessions,name));
        if(alive(s.pid))result.clients.push({client:s.client,startedAt:s.startedAt,reconnect:s.loadedDigest!==disk});
      }catch{}
    }
  }
  return result;
}
function ensure(){
  const s=status();
  check(!s.issues.includes('RECONNECT'),'RECONNECT_REQUIRED');
  check(!s.issues.includes('RUNTIME_DRIFT'),'RUNTIME_DRIFT');
}
function criticalDifferences(a,b){
  const ids=new Set([...Object.keys(a.rows),...Object.keys(b.rows)]);
  return [...ids].filter(f=>/^(src\/(autonomy|engineering)\/|scripts\/oma-(?:release|native|workflow|web-check)\.cjs|src\/agents\/integrations\/antigravity\/progress-deadline\.js|config\/workflow\.json)/.test(f)&&
    !['src/autonomy/service.js','src/engineering/audit.js'].includes(f)&&a.rows[f]!==b.rows[f]);
}
// Operator only. The MCP service cannot invoke this or choose the clone to run.
function promote(source,expected){
  const {validateLocation,git}=require('./repository');
  check(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(expected),'COMMIT_REQUIRED');
  const before=readConfig(),local=inventory(here);
  const validate=()=>{
    validateLocation(source);
    check(git(source,['rev-parse','--verify','HEAD^{commit}']).trim()===expected,'SOURCE_MOVED');
    check(!git(source,['status','--porcelain','--untracked-files=all']).trim(),'DIRTY_RELEASE');
    const candidate=inventory(source);
    check(!criticalDifferences(local,candidate).length,'RELEASE_MISMATCH');
    return candidate.digest;
  };
  const releaseDigest=validate();
  const tests=['scripts','tests'].flatMap(d=>fs.readdirSync(path.join(source,d)).filter(f=>/^[\w.-]+\.test\.cjs$/.test(f)).map(f=>d+'/'+f));
  check(tests.includes('scripts/operations.test.cjs')&&tests.some(f=>f.startsWith('tests/')),'MISSING_TESTS');
  const r=require('node:child_process').spawnSync(process.execPath,['--test','--test-concurrency=2','--test-reporter=tap',...tests],
    {cwd:source,windowsHide:true,timeout:300000,encoding:'utf8',maxBuffer:12*1024*1024,env:{...process.env,OMA_OFFLINE:'1'}});
  const count=Number(r.stdout?.match(/^# pass (\d+)\s*$/m)?.[1]);
  if(r.status!==0||!count||!/^# fail 0\s*$/m.test(r.stdout)||!/^# cancelled 0\s*$/m.test(r.stdout)){
    process.stderr.write((r.stderr||'')+(r.stdout||'').slice(-1600));
    check(false,'RELEASE_TESTS_FAILED');
  }
  const unlock=lock(path.join(directory(path.dirname(config)),'release.lock'));check(unlock,'RELEASE_BUSY');
  try{
    check(validate()===releaseDigest&&inventory(here).digest===local.digest&&local.digest===loaded,'RELEASE_CHANGED');
    check(JSON.stringify(readConfig())===JSON.stringify(before),'BINDING_CHANGED');
    const next={...before,omaRepository:source,verifiedCommit:expected,runtimeDigest:local.digest,releaseDigest,verifiedAt:Date.now(),passed:count};
    write(config+'.previous',before);
    write(config,next);
    return {verifiedCommit:expected,releaseDigest,runtimeDigest:local.digest,passed:count};
  }finally{unlock();}
}
function restore(){
  const unlock=lock(path.join(directory(path.dirname(config)),'release.lock'));check(unlock,'RELEASE_BUSY');
  try{
    const prev=read(config+'.previous');
    if(prev.omaRepository)require('./repository').validateLocation(prev.omaRepository);
    if(Object.keys(prev).length)write(config,prev);
    else if(fs.existsSync(config))fs.unlinkSync(config);
    return {restored:true};
  }finally{unlock();}
}
module.exports={register,inventory,compare,status,ensure,promote,restore,readConfig,criticalDifferences};
