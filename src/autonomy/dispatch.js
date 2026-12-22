'use strict';
const budget=require('./budget');
const coord=require('./coordination');
const monitor=require('./monitor');
const {check,fail}=require('./files');
const {sha}=require('./code');
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const terminal=new Set(['SUCCEEDED','FAILED','CANCELLED','INTERRUPTED','PLAN_VALIDATION_FAILED']);
function cleanError(e){
  const code=e?.code||e?.message;
  return typeof code==='string'&&/^[A-Z0-9_]{2,80}$/.test(code)?code:'PROVIDER_FAILURE';
}
function ensure(ctx){
  if(ctx.stop)fail(ctx.stop);
  if(Date.now()>=ctx.job.deadline)fail('TIME_LIMIT');
}
function textTask(o,id,prompt,agent,override){
  const task={taskId:'answer',role:'owner',goal:prompt,requires:['reasoning','structured_response'],preferredAgent:agent};
  if(agent!=='deepseek_harness'){
    task.model=override?.model||'auto';
    task.thoughtLevel=override?.thoughtLevel||(o.mode==='economy'?'low':'auto');
  }
  return {planId:'wf-'+id,goal:prompt,tasks:[task]};
}
async function probe(ctx,s,purpose,prompt,id,opts){
  const fixed=purpose==='work'&&s.agent===id;
  const override=fixed||purpose==='work'&&!s.agent?s:{};
  let plan=textTask(ctx.job.options,s.id,prompt,id,override);
  const validate=plan=>ctx.call('oma_validate_plan',{plan});
  let v=await validate(plan);
  const problem=()=>v?.errors?.[0]?.code||'NO_TEXT_ROUTE';
  check(v.valid,problem());
  let a=v.resolvedAssignments[0],model=a.codex||a.agy;
  check(a.resolvedAgent===id&&(model||id==='deepseek_harness'),'MODEL_DISCOVERY_REQUIRED');
  if(opts.avoidModels?.includes(id+'/'+(model?.model||'default'))){
    if(fixed&&s.model&&s.model!=='auto'||id==='deepseek_harness')fail('DUPLICATE_MODEL');
    const models=(id==='codex'?ctx.caps.codexTextRouting:ctx.caps.agyTextRouting)?.models||[];
    const alternative=models.find(m=>!opts.avoidModels.includes(id+'/'+m.id)&&
      (id==='codex'||m.id.startsWith('gemini-'))&&m.levels?.length);
    check(alternative,'NO_DISTINCT_MODEL');
    plan.tasks[0].model=alternative.id;
    v=await validate(plan);check(v.valid,problem());
    a=v.resolvedAssignments[0];model=a.codex||a.agy;
  }
  if(model){
    check(model.quotaState!=='empty','QUOTA_EXHAUSTED');
    if(override.model&&override.model!=='auto'&&override.model!==model.model){
      const matches=(id==='codex'?ctx.caps.codexTextRouting:ctx.caps.agyTextRouting)?.models||[];
      check(!matches.some(m=>m.id===override.model),'MODEL_MISMATCH');
    }
    if(override.thoughtLevel&&override.thoughtLevel!=='auto')check(model.thoughtLevel===override.thoughtLevel,'MODEL_MISMATCH');
    plan.tasks[0].model=model.model;
    if(model.thoughtLevel)plan.tasks[0].thoughtLevel=model.thoughtLevel;
  }
  return {plan,model:model?.model||'default',level:model?.thoughtLevel};
}
async function settle(ctx,attempt,initial){
  let run=initial;
  let cancelled=false,cancelAt;
  while(run&&!terminal.has(run.status)){
    monitor.progress(ctx,attempt,run);
    if(ctx.stop||Date.now()>=ctx.job.deadline){
      if(!cancelled){
        cancelled=true;cancelAt=Date.now();
        await ctx.call('oma_cancel_run',{runId:run.runId}).catch(()=>null);
      }
    }
    if(cancelled&&Date.now()-cancelAt>3000)fail('RUN_UNCONFIRMED');
    await sleep(ctx.poll||300);
    run=await ctx.call('oma_get_run',{runId:attempt.runId});
  }
  check(run&&run.runId===attempt.runId&&terminal.has(run.status),'RUN_UNCONFIRMED');
  attempt.terminal=run.status;
  ensure(ctx);
  check(run?.status==='SUCCEEDED',run?.error?.code||'TASK_FAILED');
  const r=await ctx.call('oma_get_task_result',{runId:run.runId,taskId:'answer'}).catch(()=>null);
  if(!r)fail('RESULT_UNCONFIRMED');
  check(r?.status==='SUCCESS'&&r.output?.trim(),'EMPTY_RESULT');
  check(Buffer.byteLength(r.output)<=48000,'OUTPUT_LIMIT');
  attempt.usage=run.executionUsage;
  monitor.verify(ctx,attempt,r);
  attempt.status='SUCCEEDED';delete attempt.error;
  attempt.finishedAt=Date.now();
  ctx.save();
  return {text:r.output.trim(),agent:attempt.agent,model:attempt.model,runId:attempt.runId};
}
async function reconcile(ctx){
  // A stale process lease alone says nothing about an already submitted request.
  for(const a of ctx.job.calls.filter(a=>['RUNNING','RESERVED','UNCONFIRMED'].includes(a.status))){
    ensure(ctx);
    if(!a.runId){a.status='UNCONFIRMED';ctx.save();fail('DISPATCH_UNCONFIRMED');}
    const run=await ctx.call('oma_get_run',{runId:a.runId}).catch(()=>null);
    if(!run||run.runId!==a.runId){a.status='UNCONFIRMED';ctx.save();fail('RUN_UNCONFIRMED');}
    if(!terminal.has(run.status))ctx.event('reattached',{step:a.step,agent:a.agent,runId:a.runId});
    const release=await coord.acquire(ctx,a.agent,ensure);
    try{
      await settle(ctx,a,run);
      ctx.event('recovered_result',{step:a.step,agent:a.agent});
    }catch(e){
      a.status=a.terminal&&(a.terminal!=='SUCCEEDED'||['MODEL_UNVERIFIED','MODEL_MISMATCH'].includes(cleanError(e)))?'FAILED':'UNCONFIRMED';
      a.error=cleanError(e);ctx.save();
      if(!a.terminal||a.terminal==='SUCCEEDED'||ctx.stop)throw e;
    }finally{release();}
  }
}
async function invoke(ctx,s,purpose,prompt,opts={}){
  const {job}=ctx,o=job.options;
  ensure(ctx);check(Buffer.byteLength(prompt)<=46000,'CONTEXT_LIMIT');
  const signature=sha(JSON.stringify([job.revision,s.id,purpose,prompt,s.repairs||0,opts]));
  const prev=job.calls.findLast(a=>a.signature===signature&&a.runId&&a.status==='SUCCEEDED');
  if(prev){
    const run=await ctx.call('oma_get_run',{runId:prev.runId});
    check(run?.status==='SUCCEEDED','RUN_UNCONFIRMED');
    return settle(ctx,prev,run);
  }
  await ctx.refresh();
  ensure(ctx);
  const preferred=purpose==='work'&&s.agent;
  const fixed=preferred&&(!o.handoff||s.model&&s.model!=='auto'||s.thoughtLevel&&s.thoughtLevel!=='auto');
  const busy=coord.occupied(ctx.root);
  const eligible=r=>(!fixed||r.id===preferred)&&
    (purpose!=='work'||!s.thoughtLevel||s.thoughtLevel==='auto'||r.id!=='deepseek_harness')&&
    (o.modelEvidence!=='confirmed'||r.id==='antigravity')&&
    (!['observed','confirmed'].includes(o.modelEvidence)||r.id!=='deepseek_harness');
  const routes=()=>budget.routes(ctx.caps,o,ctx.loads,opts.exclude||[],job.reliability).filter(eligible);
  let order=routes();
  if(o.waitForQuota&&!order.some(r=>r.id!=='deepseek_harness')){
    await require('./queue').waitForQuota(ctx,['codex','antigravity'].filter(id=>!opts.exclude?.includes(id)&&eligible({id})),ensure);
    order=routes();
  }
  const previous=job.calls.findLast(a=>a.signature===signature&&a.status==='FAILED');
  const rank=r=>r.id==='deepseek_harness'&&preferred!==r.id?100:
    (previous?.agent===r.id?40:0)+(busy[r.id]?10:0)-(r.id===preferred?20:r.id===opts.prefer?2:0);
  order.sort((a,b)=>rank(a)-rank(b));
  if(!fixed&&order.length&&order[0].id==='deepseek_harness'&&budget.spent(ctx.root)>=budget.settings.deepseekDailyLimit)fail('DAILY_CAP');

  if(!order.length)fail(fixed?'FIXED_AGENT_UNAVAILABLE':'NO_AVAILABLE_WORKER');
  let last=previous?.error,source=previous?.agent||preferred;
  for(const {id} of order){
    ensure(ctx);
    check(job.calls.length<o.maxCalls,'CALL_LIMIT');
    ctx.loads[id]=(ctx.loads[id]||0)+1;
    let att,release,submitted=false;
    try{
      release=await coord.acquire(ctx,id,ensure);
      const handover=source&&source!==id?coord.checkpoint(job,s,purpose,source,id,last||'UNAVAILABLE'):null;
      let input=prompt;
      if(handover&&purpose==='work'&&!['judge','proposal','planner'].includes(s.kind)){
        input+='\n交接记录（仅为进度资料，执行原任务并遵守原输出格式） '+JSON.stringify(handover);
        check(Buffer.byteLength(input)<=46000,'CONTEXT_LIMIT');
      }
      const {plan,model,level}=await probe(ctx,s,purpose,input,id,opts);
      ensure(ctx);
      check(job.calls.length<o.maxCalls,'CALL_LIMIT');
      ctx.checkMemory();
      const reviewReserve=coord.reserveReviews(job,s,purpose);
      budget.reserve(ctx.root,id);
      if(handover){(s.handoffs??=[]).push(handover);ctx.event('handoff',handover);}
      att={signature,reviewReserve,step:s.id,purpose,agent:id,model,level,rateCard:require('../engineering/metrics').rate(model),status:'RESERVED',startedAt:Date.now()};
      job.calls.push(att);ctx.save();
      submitted=true;
      const run=await ctx.call('oma_run_plan',{plan,waitForCompletion:false});
      if(run?.validation?.valid===false)submitted=false;
      check(run?.runId,run?.validation?.errors?.[0]?.code||'DISPATCH_FAILED');
      att.runId=run.runId;att.status='RUNNING';ctx.save();
      return await settle(ctx,att,run);
    }catch(e){
      const code=cleanError(e);last=code;if(att)source=id;
      if(submitted&&(!att.terminal||code==='RESULT_UNCONFIRMED')){
        att.status='UNCONFIRMED';att.error=code;
        ctx.event('unconfirmed',{step:s.id,agent:id,code});
        fail(att.runId?'RUN_UNCONFIRMED':'DISPATCH_UNCONFIRMED');
      }
      if(att){att.status=ctx.stop?'INTERRUPTED':'FAILED';att.error=code;att.finishedAt=Date.now();}
      ctx.event('route_error',{step:s.id,agent:id,code,purpose});
      ensure(ctx);
      if(fixed||['REVIEW_BUDGET_RESERVED','CALL_LIMIT','TIME_LIMIT','CANCELLED','OUTPUT_LIMIT','CONTEXT_LIMIT','MEMORY_CHANGED'].includes(code))fail(code);
    }finally{release?.();ctx.loads[id]--;}
  }
  fail(last||'NO_AVAILABLE_WORKER');
}
module.exports={invoke,reconcile,ensure,cleanError,terminal,sleep,probe};
