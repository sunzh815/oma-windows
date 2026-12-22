'use strict';

const {DEFAULT_EXECUTION_TIMEOUT_MS: initial, MAX_EXECUTION_TIMEOUT_MS: maximum,
  EXECUTION_TIMEOUT_ENV} = require('../../../execution/execution-timeout');

function limits(timeoutMs = initial, configured = Boolean(process.env[EXECUTION_TIMEOUT_ENV]?.trim())) {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > maximum) throw Error('INVALID_DEADLINE');
  return {initialMs:Math.min(initial,timeoutMs), idleMs:45000,
    hardMs:configured || timeoutMs !== initial ? timeoutMs : maximum};
}

function isProgress(update) {
  return ['agent_message_chunk','agent_thought_chunk'].includes(update?.sessionUpdate)
    && update.content?.type === 'text' && typeof update.content.text === 'string'
    && update.content.text.replace(/\u200b/g, '').trim().length > 0;
}

// Monotonic time since ACP launch. The timer wakes at the old boundary and
// rechecks the current deadline, so busy streams don't create a timer per chunk.
function watchProgress({clock, budget, expire, schedule=setTimeout, clear=clearTimeout}) {
  const {initialMs,idleMs,hardMs}=budget;
  let due=initialMs, last=null, count=0, timer, stopped=false, reason=null;
  let lastChunk=null,repeats=0,ignored=0;
  function check(now=clock()) {
    if(stopped) return false;
    if(now<due) return true;
    reason=due===hardMs?'HARD_TIMEOUT':last===null?'FIRST_PROGRESS_TIMEOUT':'IDLE_TIMEOUT';
    stop();
    expire(reason);
    return false;
  }
  function arm(){
    if(check()) timer=schedule(arm,Math.max(1,Math.ceil(due-clock())));
  }
  function progress(update){
    const now=clock();
    if(!isProgress(update) || !check(now))return;
    // Ignore duplicate long content. Individual token fragments and short punctuation remain valid.
    const chunk=update.content.text.replace(/\s+/g,' ').trim();
    if(chunk.length>=32){
      const digest=require('node:crypto').createHash('sha256').update(update.sessionUpdate+'\0'+chunk).digest('hex');
      if(digest===lastChunk){repeats++;ignored++;return;}
      lastChunk=digest;repeats=0;
    }else{lastChunk=null;repeats=0;}
    last=now;
    count++;
    due=Math.min(hardMs,Math.max(initialMs,last+idleMs));
  }
  function snapshot(){
    const now=clock();
    return {...budget,elapsedMs:now,progressEvents:count,repeatEvents:repeats,ignoredRepeats:ignored,lastProgressMs:last,
      idleForMs:last===null?null:now-last,extendedByMs:due-initialMs,
      remainingMs:Math.max(0,due-now),reason};
  }
  function stop(){stopped=true;clear(timer);}
  arm();
  return {progress,check,stop,snapshot};
}

const active=new Map();
function track(runId,taskId,read) {
  if(!active.has(runId)) active.set(runId,new Map());
  const tasks=active.get(runId);
  tasks.set(taskId,read);
  return ()=>{tasks.delete(taskId);if(!tasks.size)active.delete(runId);};
}
function progressFor(runId){
  return Array.from(active.get(runId)||[],([taskId,read])=>({taskId,...read()}));
}
module.exports={limits,watchProgress,progressFor,track,isProgress};
