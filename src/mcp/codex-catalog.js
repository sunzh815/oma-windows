'use strict';

const {spawn}=require('node:child_process');
const readline=require('node:readline');
const {resolveExecutable}=require('../agents/integrations/codex/adapter');
const {validId,validLevel}=require('../plan/codex-text-policy');

function inventory(rows) {
  const visible=rows.filter(m=>!m.hidden && validId(m.model));
  const models=visible.map(m=>({
    id:m.model, name:String(m.displayName || m.model).slice(0,100),
    description:String(m.description||'').slice(0,250),
    levels:[...new Set((m.supportedReasoningEfforts||[]).map(e=>e.reasoningEffort).filter(validLevel))],
    defaultLevel:validLevel(m.defaultReasoningEffort)?m.defaultReasoningEffort:null
  }));
  if(!models.length)throw Error('CODEX_EMPTY_CATALOG');
  return {models,defaultModel:visible.find(m=>m.isDefault)?.model,observedAt:new Date().toISOString()};
}

// A local, short-lived stdio connection. No thread, turn, workspace or prompt.
function inspect(adapter) {
  const file=resolveExecutable(adapter.executable,adapter.env);
  return new Promise((resolve,reject)=>{
    const child=spawn(file,['app-server','--listen','stdio://'],{
      env:adapter.env,windowsHide:true,shell:false,stdio:['pipe','pipe','ignore']
    });
    const lines=readline.createInterface({input:child.stdout});
    let id=1,done=false,killTimer;
    const rows=[],cursors=new Set();
    const timer=setTimeout(()=>finish('CODEX_CATALOG_TIMEOUT'),15000);
    function finish(code){
      if(done)return;
      done=true;
      clearTimeout(timer);
      lines.close();
      child.stdin.end();
      if(child.exitCode===null)killTimer=setTimeout(()=>child.kill(),1500).unref();
      if(code)return reject(Error(code));
      try{resolve(inventory(rows));}catch(error){reject(error);}
    }
    function send(msg){child.stdin.write(JSON.stringify(msg)+'\n');}
    child.on('error',()=>finish('CODEX_CATALOG_LAUNCH_FAILED'));
    child.stdin.on('error',()=>finish('CODEX_CATALOG_PIPE_FAILED'));
    child.once('close',()=>{finish('CODEX_CATALOG_CLOSED');clearTimeout(killTimer);});
    lines.on('line',line=>{
      if(done)return;
      let msg;
      try{msg=JSON.parse(line);}catch{return finish('CODEX_CATALOG_INVALID');}
      if(msg?.id!==id || msg.method)return;
      if(!msg.result || msg.error)return finish('CODEX_CATALOG_RPC_FAILED');
      let cursor;
      if(id===1)send({method:'initialized'});
      else {
        if(!Array.isArray(msg.result.data))return finish('CODEX_CATALOG_INVALID');
        rows.push(...msg.result.data);
        cursor=msg.result.nextCursor;
        if(!cursor)return finish();
        if(typeof cursor!=='string'||cursors.has(cursor)||cursors.size>=100)return finish('CODEX_CATALOG_PAGINATION');
        cursors.add(cursor);
      }
      send({method:'model/list',id:++id,params:{limit:100,includeHidden:false,cursor}});
    });
    send({method:'initialize',id,params:{clientInfo:{name:'oma_inventory',title:'OMA',version:'1.0.0'}}});
  });
}

// A provider refusal applies to the current CLI environment only. Never retry a worker task.
const refusals=new WeakMap();
function refused(adapter,id,result) {
  if(!validId(id)||result?.status!=='ERROR')return false;
  const failed=result.metadata?.events?.some(e=>{
    if(e?.type!=='turn.failed')return false;
    try{
      const err=JSON.parse(e.error.message)?.error;
      return err?.code==='model_not_found'&&err.message?.includes("'"+id+"'");
    }catch{return false;}
  });
  if(!failed)return false;
  if(!refusals.has(adapter))refusals.set(adapter,new Map());
  refusals.get(adapter).set(id,Date.now()+3600000);return true;
}
function available(adapter,snapshot){
  const blocked=refusals.get(adapter);
  if(!blocked)return snapshot;
  const models=snapshot.models.filter(m=>!(blocked.get(m.id)>Date.now()));
  if(!models.length)throw Error('CODEX_EMPTY_CATALOG');
  return {...snapshot,models,defaultModel:models.some(m=>m.id===snapshot.defaultModel)?snapshot.defaultModel:models[0].id};
}
function makeCatalog(adapter) {
  let cached,reading;
  return async function catalog(refresh=false) {
    if(!refresh && cached && Date.now()-Date.parse(cached.observedAt)<60000)return available(adapter,cached);
    if(!reading){
      cached=null;
      reading=inspect(adapter).then(value=>cached=value).finally(()=>{reading=null;});
    }
    return available(adapter,await reading);
  };
}
module.exports={makeCatalog,inventory,refused,available};
