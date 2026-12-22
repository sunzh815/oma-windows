'use strict';

const {AsyncLocalStorage}=require('node:async_hooks');
const {classify,eligible}=require('./agy-text-policy');
const {profileScore,publicSelection,localAdjustment,report}=require('./resources');
const scope=new AsyncLocalStorage();
const validId=s=>typeof s==='string' && /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$/.test(s);
const validLevel=s=>typeof s==='string' && /^[a-z][a-z0-9_-]{0,31}$/.test(s);
const order=['none','minimal','low','medium','high','xhigh','max','ultra'];
function stop(code) {throw Object.assign(Error(code),{code});}

function rank(m,kind,wanted,defaultModel){
  const text=m.description||'';
  let score=m.id===defaultModel?4:0;
  if(m.levels.includes(wanted))score+=30;
  if(/\blegacy\b/i.test(text))score-=8;
  if(kind==='extraction' && /\b(fast|easier|simpler|lightweight)\b/i.test(text))score+=15;
  if(['engineeringReview','reasoning'].includes(kind) && /\b(complex|reasoning|professional)\b/i.test(text))score+=15;
  if(['engineering','planning'].includes(kind) && /\b(coding|programming)\b/i.test(text))score+=10;
  if(['writing','general'].includes(kind) && /\b(writing|everyday)\b/i.test(text))score+=8;
  return score;
}

function select(t,enabled,info=scope.getStore(),exclude=[]){
  const keys=['thoughtLevel','thought_level','effort'].filter(k=>Object.hasOwn(t,k));
  const explicit=Object.hasOwn(t,'model')||keys.length;
  if(!enabled||!eligible(t)||!info){
    if(explicit)stop('CODEX_MODEL_REQUIRES_TEXT_ROUTE');
    return null;
  }
  if(keys.length>1)stop('CODEX_MULTIPLE_THINKING_LEVELS');
  if(info.failure)stop('CODEX_CATALOG_UNAVAILABLE');
  const model=Object.hasOwn(t,'model')?t.model:info.configuredModel||'auto';
  const effort=keys.length?t[keys[0]]:info.configuredEffort||'auto';
  const fixed=model!=='auto',manual=effort!=='auto';
  const {kind,level,reasons}=classify(t);
  const wanted=manual?effort:level;
  if(fixed && (!validId(model)||!info.models.some(m=>m.id===model)))stop('CODEX_MODEL_UNAVAILABLE');
  const candidates=info.models.filter(m=>(fixed?m.id===model:!exclude.includes(m.id)) && (!manual||m.levels.includes(effort)));
  if(!candidates.length)stop('CODEX_THINKING_LEVEL_UNSUPPORTED');
  if(!fixed&&report('codex').status==='empty')stop('CODEX_QUOTA_EXHAUSTED');
  const recent=m=>require('./routing-history').stats('codex',kind,m.id);
  const score=m=>rank(m,kind,wanted,info.defaultModel)+(fixed?0:localAdjustment(recent(m).adjustment)+profileScore('codex',m.id,kind));
  const best=candidates.sort((a,b)=>score(b)-score(a))[0];
  const distance=l=>Math.abs(order.indexOf(l)-order.indexOf(wanted));
  const depth=best.levels.filter(l=>order.includes(l)).sort((a,b)=>distance(a)-distance(b))[0];
  const thoughtLevel=best.levels.includes(wanted)?wanted:depth||best.levels.find(l=>l===best.defaultLevel)||null;
  if(thoughtLevel!==wanted)reasons.push(thoughtLevel?'采用模型支持的相邻档位':'由 Codex 控制推理深度');
  const evidence=recent(best);
  if(!fixed&&evidence.samples)reasons.push('参考本机同类任务的完成记录');
  return {model:best.id,thoughtLevel,kind,reasons,...publicSelection('codex',best.id,kind,fixed),...(!fixed&&evidence.samples?{history:evidence}:{}),
    modelSource:fixed?(Object.hasOwn(t,'model')?'manual':'environment'):'auto',
    thoughtLevelSource:manual?(keys.length?'manual':'environment'):thoughtLevel?'auto':'provider'};
}
module.exports={scope,select,validId,validLevel};
