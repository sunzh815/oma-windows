'use strict';
const fs=require('node:fs'),path=require('node:path');
const {randomUUID}=require('node:crypto');
const {check,read,write,lock,directory}=require('./files');
const {cleanError,sleep}=require('./dispatch');
const {execute}=require('./steps');
const {change}=require('./planner');
const {sha}=require('./code');
const {parallel}=require('./budget');
const active=new Set(['QUEUED','RUNNING']);
const transient=/UNAVAILABLE|NO_AVAILABLE|TIMEOUT|BUSY|ERROR|FAILURE|TASK_FAILED|QUOTA|RATE_LIMIT/;
function verify(nodes){
  for(const n of nodes){
    if(n.repositoryBundle){
      const b=n.repositoryBundle;
      check(sha(fs.readFileSync(b.path))===b.sha256&&(!b.proofSha256||sha(fs.readFileSync(b.proofFile))===b.proofSha256),'ARTIFACT_DRIFT');
    }
    if(!n.artifact)continue;
    const a=n.artifact;
    check(fs.lstatSync(a.path).isFile()&&sha(fs.readFileSync(a.path))===a.sha256&&
      sha(fs.readFileSync(a.path+'.patch'))===a.patchSha256,'ARTIFACT_DRIFT');
  }
}
function summary(j,full=false){
  const totals={};
  for(const c of j.calls)totals[c.agent]=(totals[c.agent]||0)+1;
  const ids=new Set(j.nodes.flatMap(n=>n.needs));
  return {jobId:j.jobId,status:j.status,revision:j.revision,error:j.error,mode:j.options.mode,strategy:j.strategy,priority:j.options.priority,
    ...(j.bundle&&j.status==='SUCCEEDED'?{bundle:j.bundle}:{}),repository:j.repository,
    deadline:new Date(j.deadline).toISOString(),unattended:!!j.options.unattended,
    observations:j.calls.filter(a=>a.progress||a.modelEvidence).map(a=>({step:a.step,purpose:a.purpose,agent:a.agent,status:a.status,progress:a.progress,evidence:a.modelEvidence})),
    calls:j.calls.length,maxCalls:j.options.maxCalls,byAgent:totals,parallel:j.capacity,
    skillIds:j.skills?.map(x=>x.id),memoryIds:j.notes.map(n=>n.id),steps:j.nodes.map(s=>({
      id:s.id,kind:s.kind,needs:s.needs,status:s.status,priority:s.priority,agent:s.owner,
      model:s.resolvedModel,error:s.error,repairs:s.repairs,review:s.reviewResult?.verdict,
      tests:s.evidence?.passed,artifact:s.artifact?.path,comparison:s.comparison,
      ...(full&&{goal:s.goal,handoffs:s.handoffs,consultation:s.consultation,casebook:s.casebook,context:s.context,challenge:s.challenge,challenger:s.challenger,sourceHash:s.tree?.sha256,baseline:s.before,reviewResult:s.reviewResult,testEvidence:s.evidence,feedback:s.feedback})
    })),outputs:j.nodes.filter(n=>!ids.has(n.id)&&n.status==='DONE'&&n.kind!=='planner')
      .map(n=>({id:n.id,...(n.artifact?{artifact:n.artifact}:{text:n.output})})),
    ...(full?{collaboration:require('../engineering/value').outcomes(j),metrics:require('../engineering/metrics').metrics([j]),reliability:j.reliability,events:j.events,attempts:j.calls,usageAtStart:j.initialUsage,usageAtEnd:j.lastUsage,reportPath:j.reportPath}:
      {recent:j.events.slice(-4)})};
}
function revise(j,cmd,dir){
  const graph=structuredClone(j.nodes);
  const version=path.join(dir,'revision-'+j.revision+'.json');
  let changed;
  if(cmd.action==='change'){
    changed=change(graph,cmd.step,cmd.patch);
    if(j.nodes.some(n=>n.kind==='judge'))check(cmd.patch.goal===undefined,'CHANGE_COMPETITION_GOAL_REQUIRES_NEW_JOB');
  }else{
    check(Number.isInteger(cmd.revision)&&cmd.revision>=0&&cmd.revision<j.revision,'INVALID_REVISION');
    const prior=read(path.join(dir,'revision-'+cmd.revision+'.json'));
    verify(prior);
    require('../engineering/cases').restore(prior,j.nodes);
    graph.splice(0,graph.length,...prior);
    changed=graph.filter(n=>n.status!=='DONE').map(n=>n.id);
  }
  write(version,j.nodes);
  j.nodes=graph;j.revision++;j.status='PAUSED';delete j.error;delete j.bundle;
  return changed;
}
function resetRunning(j){
  for(const n of j.nodes)if(n.status==='RUNNING')n.status='PENDING';
}
function bundle(j,dir){
  if(j.options.repository){
    const b=j.nodes.find(s=>s.kind==='integration')?.repositoryBundle;
    check(b&&sha(fs.readFileSync(b.path))===b.sha256,'ARTIFACT_DRIFT');
    j.bundle=b;return;
  }
  const all=j.nodes.filter(n=>n.artifact);
  const selected=all.some(n=>n.kind==='judge')?all.filter(n=>n.kind==='judge'):all;
  if(!selected.length)return;
  const parts=selected.map(n=>fs.readFileSync(n.artifact.path+'.patch','utf8'));
  const contents=parts.join('');
  const destination=path.join(dir,'delivery-'+j.revision+'-'+randomUUID()+'.patch');
  fs.writeFileSync(destination,contents,{flag:'wx'});
  j.bundle={path:destination,sha256:sha(contents),files:selected.map(n=>n.artifact.file)};
}
function report(j,dir){
  j.reportPath=path.join(dir,'report.json');
  write(j.reportPath,summary(j,true));
}
function applyCommand(j,cmd,dir){
  if(cmd.action==='prioritize'){
    const item=j.nodes.find(n=>n.id===cmd.step);
    check(item&&item.status==='PENDING','NOT_PENDING');
    const priority=Math.max(...j.nodes.map(n=>n.priority))+1;
    const boost=n=>{n.priority=priority;for(const id of n.needs)boost(j.nodes.find(t=>t.id===id));};
    boost(item);
  }else if(cmd.action==='pause')j.status='PAUSED';
  else if(cmd.action==='cancel')j.status='CANCELLED';
  else return revise(j,cmd,dir);
}
async function run(deps,id){
  const dir=path.join(deps.root,id),file=path.join(dir,'state.json');
  const release=lock(path.join(dir,'owner.lock'));
  if(!release)return;
  try{
    const j=read(file);
    check(j.client===deps.client&&id===j.jobId,'JOB_SCOPE');
    if(!active.has(j.status))return;
    resetRunning(j);
    const save=()=>{j.updatedAt=Date.now();write(file,j);};
    const event=(kind,detail={})=>{j.events.push({at:Date.now(),kind,...detail});save();};
    let pending,cachedAt=0;
    const ctx={job:j,jobDir:dir,root:deps.root,call:deps.call,save,event,loads:{},poll:deps.poll,
      checkMemory(){
        if(j.skills?.length)require('../engineering/skills').library(deps.root).selected(j.skills.map(s=>s.id));
        if(!j.notes.length)return;
        const activeIds=deps.memory.activeIds();
        check(j.notes.every(n=>activeIds.includes(n.id)),'MEMORY_CHANGED');
      },
      async refresh(force=false){
        if(!force&&ctx.caps&&Date.now()-cachedAt<60000)return;
        if(!pending)pending=deps.call('oma_get_capabilities',force?{refreshUsage:true}:{}).then(c=>{
          j.lastUsage=c.resourceUsage;ctx.caps=c;cachedAt=Date.now();
          j.capacity=parallel(c,j.options.parallel);
        }).finally(()=>pending=null);
        return pending;
      }};
    const running=new Map(),queue=path.join(dir,'command.json');
    let cmd;
    function control(){
      if(ctx.stop)return;
      if(Date.now()>=j.deadline){ctx.stop='TIME_LIMIT';return;}
      if(!fs.existsSync(queue))return;
      cmd=read(queue);
      if(cmd.action==='prioritize'){
        try{applyCommand(j,cmd,dir);event(cmd.action,{step:cmd.step});}
        catch(e){event('command_failed',{error:cleanError(e)});}
        fs.unlinkSync(queue);cmd=null;
      }else ctx.stop='CONTROL';
    }

    j.status='RUNNING';j.pid=process.pid;delete j.error;
    event('running',{revision:j.revision});
    const timer=setInterval(()=>{try{control();}catch{ctx.stop='CONTROL_IO_ERROR';}},150);
    try{
      control();
      if(!ctx.stop){
        verify(j.nodes);
        ctx.checkMemory();
        await require('./dispatch').reconcile(ctx);
        await ctx.refresh();
      }
      while(!ctx.stop){
        control();if(ctx.stop)break;
        const status=id=>j.nodes.find(n=>n.id===id)?.status;
        const ready=j.nodes.filter(s=>s.status==='PENDING'&&s.needs.every(n=>status(n)==='DONE'))
          .sort((a,b)=>b.priority-a.priority);
        let wait=false;
        for(const s of ready){
          if(running.size>=j.capacity)break;
          if(s.retryAfter>Date.now()){wait=true;continue;}
          s.status='RUNNING';delete s.error;event('step_started',{step:s.id});
          const task=execute(ctx,s).then(()=>{
            if(s.reschedule){s.status='PENDING';delete s.reschedule;save();return;}
            s.status='DONE';event('step_done',{step:s.id});
          }).catch(e=>{
            if(ctx.stop){s.status='PENDING';return;}
            const error=cleanError(e);
            if(j.options.unattended&&transient.test(error)&&(s.retries||0)<3&&j.calls.length<j.options.maxCalls){
              s.status='PENDING';s.retries=(s.retries||0)+1;s.retryAfter=Date.now()+10000*3**(s.retries-1);
              cachedAt=0;event('backoff',{step:s.id,error,retryAt:s.retryAfter});
            }else{s.status='FAILED';s.error=error;event('step_failed',{step:s.id,error});}
          }).finally(()=>running.delete(s.id));
          running.set(s.id,task);
        }
        if(!running.size&&!wait)break;
        if(running.size)await Promise.race(running.values());
        else await sleep(300);
      }
      await Promise.allSettled(running.values());control();resetRunning(j);
      if(cmd){
        j.status='PAUSED';
        try{const changed=applyCommand(j,cmd,dir);event(cmd.action,{step:cmd.step,changed});}
        finally{fs.unlinkSync(queue);}
      }else if(ctx.stop){j.status='FAILED';j.error=ctx.stop;}
      else{
        verify(j.nodes);
        j.status=j.nodes.every(n=>n.status==='DONE')?'SUCCEEDED':'FAILED';
        if(j.status==='FAILED')j.error=j.nodes.find(n=>n.error)?.error||'DEPENDENCY_BLOCKED';
        else bundle(j,dir);
      }
    }catch(e){
      ctx.stop='FAILED';await Promise.allSettled(running.values());resetRunning(j);
      j.status='FAILED';j.error=cleanError(e);
    }finally{clearInterval(timer);}
    delete j.pid;j.events.push({at:Date.now(),kind:'finished',status:j.status});
    if(['FAILED','SUCCEEDED'].includes(j.status)){
      try{j.lastUsage=(await deps.call('oma_get_capabilities',{refreshUsage:true})).resourceUsage;}catch{}
      if(j.options.memory){
        try{
          const failed=j.status==='FAILED';
          const title=j.jobId.slice(0,8);
          const causes={REPAIR_LIMIT:'核对失败用例或退修项，必要时调整要求',NO_AVAILABLE_WORKER:'检查可用模型和额度',
            TIME_LIMIT:'缩小任务范围，核对运行预算',CALL_LIMIT:'核对模型调用预算',MEMORY_CHANGED:'重新选择有效的项目记录',
            REVIEW_BLOCKED:'先补齐评审所需的证据',DAILY_CAP:'等备用调用次数重置'};
          const detail=failed?'错误 '+j.error+'。'+(causes[j.error]||'检查失败的步骤及上下游依赖')+'。':
            '完成 '+j.nodes.length+' 步，独立验收通过 '+j.nodes.filter(n=>n.reviewResult?.verdict==='PASS').length+' 项，测试通过 '+j.nodes.filter(n=>n.evidence?.passed).length+' 个模块。';

          deps.memory.call({action:'remember',project:'oma',kind:failed?'failure':'handoff',topic:'工作流 '+title,
            text:'OMA '+j.intent.kind+' 工作流 '+title+'。'+detail,ttlDays:30});
        }catch{event('memory_skipped');}
      }
    }
    j.options.priority=require('./queue').priority(dir,j.options.priority);
    report(j,dir);save();return summary(j);
  }finally{release();}
}
module.exports={run,summary,applyCommand,verify,report,active};
