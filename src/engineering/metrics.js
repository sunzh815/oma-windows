'use strict';
const {profile}=require('./profiles');
function metrics(jobs){
  const byModel=new Map(),completed=jobs.filter(j=>j.status==='SUCCEEDED');
  let takeovers=0,reattachments=0,questions=0,confirmed=0,unresolved=0;
  let calls=0,unknown=0,usd=0,repairs=0,reviewed=0,firstPass=0,compared=0,ties=0,compressed=0;
  for(const j of jobs){
    reattachments+=(j.events||[]).filter(e=>e.kind==='reattached').length;
    for(const s of j.nodes){
      takeovers+=s.handoffs?.length||0;
      if(s.consultation?.reply)questions++;
      confirmed+=(s.casebook||[]).filter(c=>!c.firstPassed&&c.status==='required').length;
      unresolved+=(s.casebook||[]).filter(c=>c.status==='pending').length;
      repairs+=s.repairs||0;
      if(s.reviewResult){reviewed++;if(!s.repairs&&s.reviewResult.verdict==='PASS')firstPass++;}
      if(s.comparison){compared++;if(s.comparison.tied)ties++;}
      if(s.context)compressed+=Math.max(0,s.context.beforeBytes-s.context.sentBytes);
    }
    for(const a of j.calls){
      calls++;const key=a.agent+'/'+a.model;
      let row=byModel.get(key);
      if(!row){
        row={agent:a.agent,model:a.model,calls:0,completed:0,failed:0,interrupted:0,knownTokens:0,unknownUsage:0,
          inputTokens:0,outputTokens:0,durationMs:0,pricedCalls:0,referenceUsd:0};
        byModel.set(key,row);
      }
      row.calls++;
      if(a.status==='SUCCEEDED')row.completed++;
      if(a.status==='FAILED')row.failed++;
      if(a.status==='INTERRUPTED')row.interrupted++;
      if(a.finishedAt>=a.startedAt)row.durationMs+=a.finishedAt-a.startedAt;
      const {input_tokens:x,output_tokens:y}=a.usage||{};
      const valid=Number.isFinite(x)&&Number.isFinite(y)&&x>=0&&y>=0&&x+y>0;
      if(valid){row.inputTokens+=x;row.outputTokens+=y;row.knownTokens+=x+y;}else row.unknownUsage++;
      const card=a.rateCard;
      if(!valid||!Number.isFinite(card?.input)||!Number.isFinite(card?.output)){unknown++;continue;}
      const cost=(x*card.input+y*card.output)/1e6;
      row.referenceUsd+=cost;usd+=cost;row.pricedCalls++;
    }
  }
  const models=[...byModel.values()].map(row=>({...row,referenceUsd:row.pricedCalls?Number(row.referenceUsd.toFixed(6)):null}));
  return {jobs:jobs.length,succeeded:completed.length,takeovers,reattachments,questions,confirmed,unresolved,calls,repairs,reviewed,firstPass,comparisons:compared,ties,
    contextBytesSaved:compressed,unpricedCalls:unknown,partialListPriceUsd:calls>unknown?Number(usd.toFixed(6)):null,
    billedUsd:null,models,suggestions:[
      ...(ties?['出现并列，重复性任务可先单人完成再评审。']:[]),
      ...(repairs?['优先把返工条件加入下一次的测试。']:[]),
      ...(unknown?['部分模型未报告用量或价格，参考金额仅覆盖有记录的调用。']:[])
    ]};
}
function rate(model){
  const c=profile(model).catalog;
  return c&&!c.stale?{...c.usdPerMillion,fetchedAt:c.fetchedAt}:undefined;
}
module.exports={metrics,rate};
