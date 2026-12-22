'use strict';
const {keys,text,check,int}=require('./files');
const {classify}=require('../plan/agy-text-policy');
const {agents,parallel,routes}=require('./budget');
const code=require('./code');
const modes=['auto','fast','quality','economy','expert'];
function member(o){
  if(o.agent!==undefined)check(agents.includes(o.agent),'INVALID_AGENT');
  if(o.model!==undefined)check(o.agent&&o.agent!=='deepseek_harness'&&/^[\w.:-]{1,100}$/.test(o.model),'INVALID_MODEL');
  if(o.thoughtLevel!==undefined)check(o.agent!=='deepseek_harness'&&['low','medium','high','xhigh','auto'].includes(o.thoughtLevel),'INVALID_LEVEL');
}
function steps(rows,model=false){
  check(Array.isArray(rows)&&rows.length&&rows.length<=(model?4:8),'STEP_COUNT');
  const ids=new Set(),files=new Set();
  return rows.map(s=>{
    keys(s,model?['id','goal','needs']:['id','goal','needs','agent','model','thoughtLevel','code','review']);
    check(typeof s.id==='string'&&/^[a-z][a-z0-9_]{0,30}$/.test(s.id)&&!ids.has(s.id)&&
      !['constructor','prototype','planner','synthesis','judge','answer','candidate1','candidate2'].includes(s.id),'INVALID_STEP_ID');
    const needs=s.needs??[];
    check(Array.isArray(needs)&&new Set(needs).size===needs.length&&needs.every(id=>ids.has(id)),'INVALID_DEPENDENCY');
    if(s.code!==undefined){
      const f=code.validate(s.code).file.toLowerCase();
      check(!files.has(f),'FILE_CONFLICT');files.add(f);
    }
    if(s.review!==undefined)check(typeof s.review==='boolean','INVALID_REVIEW');
    ids.add(s.id);member(s);
    return {...s,goal:text(s.goal,model?500:3000),needs};
  });
}
function normalize(raw){
  keys(raw,['goal','mode','criteria','steps','planner','parallel','maxCalls','maxRepairs','timeoutMs',
    'memory','unattended','allowDeepSeek','handoff','consult','modelEvidence','priority','waitForQuota','shared','code','maxChars','review','compete','repository','challenge','adaptive','contextBytes','skills']);
  const o=structuredClone(raw);
  o.goal=text(o.goal,6000);o.mode??='auto';o.planner??='auto';
  check(modes.includes(o.mode)&&['auto','local','model'].includes(o.planner),'UNKNOWN_MODE');
  for(const k of ['unattended','allowDeepSeek','handoff','consult','shared','waitForQuota','review','compete'])if(o[k]!==undefined)check(typeof o[k]==='boolean','INVALID_SWITCH');
  o.modelEvidence??='report';o.priority??='normal';
  check(['report','observed','confirmed'].includes(o.modelEvidence),'INVALID_EVIDENCE');
  check(['urgent','normal','background'].includes(o.priority),'INVALID_PRIORITY');
  if(o.repository!==undefined){
    check(!o.code&&!o.steps&&!o.compete&&o.planner!=='model'&&o.review!==false,'CONFLICTING_PLAN');
    require('../engineering/repository').validate(o.repository);
  }
  check(o.challenge===undefined||['auto','on','off'].includes(o.challenge),'INVALID_CHALLENGE');
  check(o.adaptive===undefined||typeof o.adaptive==='boolean','INVALID_ADAPTIVE');
  if(o.contextBytes!==undefined)int(o.contextBytes,500,24000);
  if(o.skills!==undefined)check(o.memory?.project==='oma'&&Array.isArray(o.skills)&&o.skills.length<=4&&o.skills.every(id=>typeof id==='string'&&/^[a-f0-9]{20}$/.test(id)),'INVALID_SKILLS');
  if(o.code!==undefined)code.validate(o.code);
  if(o.steps!==undefined){
    check(!o.code&&!o.compete&&o.planner!=='model','CONFLICTING_PLAN');
    o.steps=steps(o.steps);
  }
  if(o.code)check(o.planner!=='model','CONFLICTING_PLAN');
  if(o.memory!==undefined){
    keys(o.memory,['project','auto','ids']);
    check(o.memory.project==='oma'&&(o.memory.auto===undefined||typeof o.memory.auto==='boolean')&&
      (!o.memory.ids||!o.memory.auto&&Array.isArray(o.memory.ids)&&o.memory.ids.length<=10&&
        o.memory.ids.every(id=>typeof id==='string'&&/^[a-f0-9]{20}$/.test(id))),'INVALID_MEMORY');
  }
  o.timeoutMs=int(o.timeoutMs??(o.unattended?8*3600000:1200000),1000,24*3600000);
  o.maxCalls=int(o.maxCalls??(o.mode==='economy'?5:16),1,60);
  o.maxRepairs=int(o.maxRepairs??1,0,2);
  o.parallel=int(o.parallel??2,1,3);
  if(o.maxChars!==undefined)int(o.maxChars,1,12000);
  o.criteria??=['满足原始需求并有可核查的依据','结论清楚，处理了主要限制和异常情况'];
  check(Array.isArray(o.criteria)&&o.criteria.length>0&&o.criteria.length<=6,'INVALID_CRITERIA');
  o.criteria=o.criteria.map(v=>text(v,180));
  return o;
}
function node(id,kind,goal,needs=[],extra={}){
  return {id,kind,goal,needs,priority:0,status:'PENDING',...extra};
}
function build(o,c){
  const intent=classify({goal:(o.repository||o.code?'代码工程 '+o.goal:o.goal)});
  const hard=['high','xhigh'].includes(intent.level);
  const ambiguous=!o.code&&(intent.kind==='general'&&o.goal.length>130||/开发一个|从零|搭建|做一个|实现一套|完成一个|多个模块|前后端|全套|分步骤/.test(o.goal));
  const capacity=parallel(c,o.parallel);
  const rich=routes(c,{allowDeepSeek:false}).filter(x=>x.state==='available').length>1;
  const compete=o.compete??(o.mode==='expert'||o.mode==='quality'&&!!o.code||
    o.mode==='auto'&&!o.shared&&rich&&hard&&o.maxCalls>=6&&/重要|高风险|慎重|多套|最优|关键决策|竞争|比选/.test(o.goal));
  const review=o.review??(o.mode==='quality'||o.mode==='auto'&&hard);
  let nodes=[];
  if(o.repository){
    nodes=o.repository.changes.map(c=>node(c.id,'module',c.goal,[],{change:c,agent:c.agent,model:c.model,thoughtLevel:c.thoughtLevel,review:true}));
    nodes.push(node('integration','integration',o.goal,nodes.map(n=>n.id)));
  }
  else if(o.steps)nodes=o.steps.map(s=>node(s.id,s.code?'code':'work',s.goal,s.needs,{review,...s}));
  else if(compete){
    nodes=[1,2].map(n=>node('candidate'+n,o.code?'code':'proposal',o.goal,[],{code:o.code,review:!!o.code}));
    nodes.push(node('judge','judge',o.goal,['candidate1','candidate2']));
  }else if(o.code)nodes=[node('answer','code',o.goal,[],{code:o.code,review:true})];
  else if(o.planner==='model'||o.planner==='auto'&&(ambiguous||hard&&o.mode==='quality')&&
      !['economy','fast'].includes(o.mode)&&o.maxCalls>=5)nodes=[node('planner','planner',o.goal,[],{review:false})];
  else nodes=[node('answer','work',o.goal,[],{review})];
  check(!o.shared||!nodes.some(n=>n.kind==='judge'),'SHARED_BLIND_CONFLICT');
  // Only AGY exposes a session receipt. Reject impossible independent checks before any paid call.
  if(o.modelEvidence==='confirmed'){
    const independent=nodes.some(n=>n.review||n.code||n.kind==='planner'&&o.review!==false)||
      o.consult||o.challenge==='on'||hard&&o.adaptive!==false&&o.challenge!=='off'&&!['fast','economy'].includes(o.mode)&&nodes.some(n=>n.kind==='work'||n.kind==='planner');
    check(!independent,'INDEPENDENT_EVIDENCE_UNAVAILABLE');
  }
  for(const n of nodes){
    const fixed=n.agent&&(!o.handoff||n.model&&n.model!=='auto'||n.thoughtLevel&&n.thoughtLevel!=='auto');
    if(fixed&&o.modelEvidence!=='report')check(n.agent!=='deepseek_harness'&&(o.modelEvidence!=='confirmed'||n.agent==='antigravity'),'INCOMPATIBLE_MODEL_EVIDENCE');
  }
  const minimumCalls=o.repository?o.repository.changes.length*(o.challenge==='off'?2:3):nodes[0].kind==='planner'?3+Number(o.review!==false):
    nodes.reduce((n,s)=>n+1+Number(!!s.code||!!s.review),0);
  check(o.maxCalls>=minimumCalls,'INSUFFICIENT_CALL_BUDGET');
  return {intent,capacity,minimumCalls,mode:o.mode,nodes};
}
function expand(o,raw,left){
  const result=JSON.parse(jsonText(raw));
  keys(result,['steps']);const parts=steps(result.steps,true);
  check(parts.length+1+Number(o.review!==false)<=left,'PLANNER_OVER_BUDGET');
  return [...parts.map(s=>node(s.id,'work',s.goal,s.needs)),
    node('synthesis','merge',o.goal,parts.map(s=>s.id),{review:o.review!==false})];
}
function jsonText(s){return s.trim().replace(/^\x60{3}(?:json)?\s*/i,'').replace(/\s*\x60{3}$/,'');}
function change(graph,id,patch){
  const item=graph.find(s=>s.id===id);
  check(item&&!['planner','integration'].includes(item.kind),'INVALID_CHANGE_TARGET');
  keys(patch,['agent','model','goal','thoughtLevel']);
  check(Object.keys(patch).length,'EMPTY_CHANGE');
  if(patch.goal!==undefined)text(patch.goal);
  if(patch.agent!==undefined){delete item.model;delete item.thoughtLevel;}
  Object.assign(item,patch);member(item);
  if(patch.goal!==undefined)item.amended=true;
  const dirty=new Set([id]);
  for(const s of graph){
    if(!dirty.has(s.id)&&!s.needs.some(d=>dirty.has(d)))continue;
    dirty.add(s.id);
    for(const key of ['draft','output','reviewResult','artifact','result','comparison','error','owner','resolvedModel','repairs','feedback','evidence','rejected','order','retries','retryAfter','before','tree','examined','proofs','repositoryBundle','suggestions','disputed','challenger','addedTests','challenge','context','failedBaseline','counters','consultation','handoffs','rejectedHashes','sharedInput'])delete s[key];
    s.status='PENDING';
  }
  return [...dirty];
}
module.exports={modes,normalize,build,expand,change,jsonText,member,node};
