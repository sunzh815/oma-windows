'use strict';
const path=require('node:path'),fs=require('node:fs');
const {keys,check,lock,read,write}=require('./files');
const {safeText}=require('../mcp/project-memory');
function file(dir,j){return path.join(dir,'board-'+j.revision+'.json');}
function notes(dir,j){
  const p=file(dir,j);
  return fs.existsSync(p)?read(p):[];
}
function status(n){
  return {id:n.id,state:n.status,agent:n.owner,review:n.reviewResult?.verdict,
    path:n.change?.path,hash:n.tree?.sha256,tests:n.evidence?.passed,error:n.error,
    waitingCases:n.casebook?.filter(r=>r.status==='pending').map(r=>r.id)};
}
function view(dir,j){
  check(j.options.shared,'BOARD_DISABLED');
  return {jobId:j.jobId,revision:j.revision,baseCommit:j.baseCommit,goal:j.options.goal,
    criteria:j.options.criteria,steps:j.nodes.map(status),updates:notes(dir,j)};
}
function post(dir,j,spec){
  check(j.options.shared,'BOARD_DISABLED');keys(spec,['text','revision']);
  check(j.revision===spec.revision,'STALE_BOARD');
  const text=safeText(spec.text),release=lock(path.join(dir,'board.lock'));check(release,'BOARD_BUSY');
  try{
    const latest=read(path.join(dir,'state.json'));
    check(latest.revision===j.revision&&latest.client===j.client&&['PAUSED','QUEUED','RUNNING'].includes(latest.status),'STALE_BOARD');
    const items=notes(dir,j);check(items.length<24,'BOARD_FULL');
    const n={id:items.length+1,at:Date.now(),text};
    items.push(n);write(file(dir,j),items);
    return {revision:j.revision,id:n.id,applies:'future drafts'};
  }finally{release();}
}
// Freeze a draft's inputs so reconnecting sees the same prompt and request identity.
function capture(ctx,s){
  const j=ctx.job;
  if(!j.options.shared||j.nodes.some(n=>n.kind==='judge'))return;
  const round=s.repairs||0;
  if(s.sharedInput?.revision===j.revision&&s.sharedInput.round===round)return s.sharedInput;
  const updates=notes(ctx.jobDir,j).slice(-5);
  const peers=j.nodes.filter(n=>n.id!==s.id&&n.status==='DONE'&&n.kind!=='planner').map(n=>{
    const row=status(n);
    if(n.reviewResult?.verdict==='PASS'&&!n.artifact&&!n.change&&n.output&&!s.needs.includes(n.id)){
      try{row.excerpt=safeText(Array.from(n.output).slice(0,240).join(''));}catch{}
    }
    return row;
  });
  s.sharedInput={round,revision:j.revision,updates,peers};
  ctx.event('board_read',{step:s.id,revision:j.revision,through:updates.at(-1)?.id||0,peers:peers.map(n=>n.id)});
  return s.sharedInput;
}
module.exports={view,post,capture};
