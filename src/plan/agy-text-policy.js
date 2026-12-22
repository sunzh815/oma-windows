'use strict';
const {AsyncLocalStorage}=require('node:async_hooks');
const {BASE}=require('../agents/integrations/antigravity/acp-adapter');
const {profileScore,publicSelection,localAdjustment,report}=require('./resources');
const prefs=require('../../config/agy-text-routing.json');
const scope=new AsyncLocalStorage();
const own=(o,k)=>Object.hasOwn(o,k);
const stop=(code,message)=>{throw Object.assign(new Error(message||code),{code});};
const key=s=>String(s).trim().toLowerCase().replace(/[\s._()-]/g,'');
const levels=['low','medium','high','xhigh'];

function eligible(t) {
  return ['owner','researcher'].includes(t.role) && !t.executionProfile &&
    !t.workerContract && !t.analysisContract && !t.testContract && !t.sessionContract &&
    !t.reviewsTaskId && Array.isArray(t.requires) && t.requires.every(k=>BASE.includes(k));
}

// The model selector and the combined model/level variants come from session/new.
function parseCatalog(session) {
  const selector=session?.configOptions?.find(x=>x.id==='model');
  const list=selector?.options || [];
  const variants=(session?.models?.availableModels||[]).map(x=>x.modelId);
  const models=list.filter(x=>typeof x.value==='string' && /^[a-zA-Z0-9_.:-]{1,128}$/.test(x.value)).map(x=>{
    const id=x.value;
    const choices=levels.filter(l=>variants.includes(id+'-'+l));
    return {id,name:String(x.name||id).slice(0,100),levels:choices,
      levelControl:choices.length?'select':variants.includes(id)?'managed':'unknown'};
  });
  if(!models.length) stop('AGY_EMPTY_CATALOG');
  return {models,defaultModel:selector.currentValue,observedAt:new Date().toISOString()};
}
function requestedModel(raw,models) {
  if(raw===undefined || raw==='auto')return null;
  if(typeof raw!=='string'||!raw.trim()||raw.length>128)stop('AGY_INVALID_MODEL');
  const normalized=key(raw);
  const exact=models.find(m=>m.id===raw);
  if(exact)return exact;
  const matches=models.filter(m=>[m.id,m.name,m.id.replace(/^gemini-\d+(?:\.\d+)?-/,'gemini-'),m.id.replace(/^gemini-(?:\d+(?:\.\d+)?-)?|^claude-/,'')]
    .some(v=>key(v)===normalized) || (normalized.length>=4 && [m.name,m.id].some(n=>key(n).replace(/^claude/,'').replace(/[0-9]+$/,'')===normalized)));
  if(matches.length!==1)stop('AGY_MODEL_UNAVAILABLE','Choose a current AGY model: '+models.map(m=>m.id).join(', '));
  return matches[0];
}
function classify(t) {
  const s=t.goal.split('【项目记忆 JSON】')[0].trim().normalize('NFKC')
    .replace(/(?:同时|一块儿?|一起|平行|同一时间)(?=.{0,15}(?:写|改|保存|编辑|提交|更新|覆盖))/g,'并发')
    .replace(/互相覆盖|相互覆盖|写入冲突|改乱了|抢写|写坏同一|抢占同一/g,'并发冲突')
    .replace(/(?:写|拟|发)(?:一[条份篇封个])?[^。！？\n]{0,24}(通知|通告|公告|介绍信|邮件)/g,'撰写$1'), parents=t.dependsOn?.length||0;
  const complex=/架构|并发|一致性|根因|排障|推导|反例|兼容性|权衡|迁移方案|深度分析|审计|回滚|architecture|concurren|root cause|trade.?off|compatibility|rollback|debugging|prove\b/i.test(s);
  const strict=/严谨证明|形式化证明|穷举|深度推演|formal proof|exhaustive/i.test(s);
  const technical=/代码|接口|单元测试|补丁|重构|程序|函数|数据库|调用方|\b(code|sql|api|diff|patch|bug|refactor)\b/i.test(s);
  const writing=/文案|润色|撰写|写作|改写|起草|重写|写一.{0,4}通知|写.{0,6}公告|readme|rewrite|draft/i.test(s);
  const planning=/任务拆解|拆分任务|分配任务|规划分工|分解任务|decompose|task breakdown/i.test(s);
  const simple=/提取|抽取|翻译|格式化|转换|只返回|仅返回|只输出|分类|纠错|转为|translate|extract|format|classify|return only/i.test(s);
  const analysis=/分析|评审|设计|比较|方案|调研|评估|综合|review|analy[sz]|compare|design|synthesi/i.test(s);
  const reasons=[];
  if(complex) reasons.push('涉及工程决策或推导');
  if(strict) reasons.push('需要严格论证');
  if(parents>=2)reasons.push('合并多个上游结果');
  if(s.length>=3000)reasons.push('材料较长');
  const hard=reasons.length>0;
  const quick=!hard && !analysis && !parents && !technical && !writing && !planning && simple && s.length<500;
  const level=strict || reasons.length>=3?'xhigh':hard?'high':quick?'low':'medium';
  const kind=planning?'planning':writing?'writing':technical?(hard?'engineeringReview':'engineering'):hard?'reasoning':quick?'extraction':'general';
  const labels={planning:'任务拆分',engineeringReview:'工程评审',engineering:'开发任务',reasoning:'复杂分析',writing:'文本创作',extraction:'短文本转换',general:'常规分析'};
  return {kind,level,reasons:[labels[kind],...reasons]};
}

function select(t,agent,enabled,catalog=scope.getStore(),exclude=[]) {
  const depthKeys=['thoughtLevel','thought_level','effort'].filter(k=>own(t,k));
  const explicit=own(t,'model')||depthKeys.length;
  if(agent!=='antigravity'||!eligible(t)||!enabled||!catalog) {
    if(explicit) stop('AGY_MODEL_REQUIRES_TEXT_ROUTE');
    return null;
  }
  if(depthKeys.length>1) stop('AGY_MULTIPLE_THINKING_LEVELS');
  if(catalog.failure)stop("AGY_CATALOG_UNAVAILABLE",catalog.failure);
  const chosen=requestedModel(t.model,catalog.models);
  const asked=depthKeys.length?t[depthKeys[0]]:'auto';
  const manual=asked!=='auto';
  if(manual&&!levels.includes(asked))stop('AGY_THINKING_LEVEL_UNSUPPORTED');
  const {kind,level,reasons}=classify(t);
  const wanted=manual?asked:level;
  const priority=prefs.prefer[kind]||[];
  const recent=m=>require('./routing-history').stats('antigravity',kind,m.id);
  const rank=m=>{
    const family=m.id.toLowerCase().replace(/^gemini-\d+(?:\.\d+)?-/,'gemini-');
    const index=priority.findIndex(prefix=>[family,m.id].some(id=>id===prefix||id.startsWith(prefix+'-')));
    const affinity=index<0?0:40-index*6;
    return affinity+(chosen?0:localAdjustment(recent(m).adjustment)+profileScore('antigravity',m.id,kind))+(m.id===catalog.defaultModel?3:0)+(m.levels.includes(wanted)?24:0)
      -(m.levelControl!=='select'&&kind!=='planning'?60:0);
  };
  const candidates=catalog.models.filter(m=>(chosen?m===chosen:!exclude.includes(m.id))&&(!manual||m.levels.includes(wanted)));
  const m=candidates.sort((a,b)=>rank(b)-rank(a))[0];
  if(!m)stop('AGY_THINKING_LEVEL_UNSUPPORTED','Requested model and thinking level are not offered together');
  if(!chosen&&report('antigravity',m.id).status==='empty')stop('AGY_QUOTA_EXHAUSTED');
  const depth=m.levels.includes(wanted)?wanted:[...m.levels].sort((a,b)=>
    Math.abs(levels.indexOf(a)-levels.indexOf(wanted))-Math.abs(levels.indexOf(b)-levels.indexOf(wanted)))[0]||null;
  if(!depth)reasons.push('模型自行控制推理深度');
  else if(depth!==wanted)reasons.push('采用模型支持的相邻档位');
  const evidence=recent(m);
  if(!chosen&&evidence.samples)reasons.push('参考本机同类任务的完成记录');
  return {model:m.id,thoughtLevel:depth,...publicSelection('antigravity',m.id,kind,chosen),...(!chosen&&evidence.samples?{history:evidence}:{}),modelSource:chosen?'manual':'auto',
    thoughtLevelSource:manual?'manual':depth?'auto':'provider',kind,reasons};
}
module.exports={scope,parseCatalog,select,eligible,levels,classify};
