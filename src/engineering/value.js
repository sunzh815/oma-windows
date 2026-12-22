'use strict';
const {routes}=require('../autonomy/budget');
const median=a=>a.length>=5?a.sort((x,y)=>x-y)[Math.floor(a.length/2)]:null;
// Measure observed interventions, not a hypothetical uplift over an unobserved single-agent run.
function outcomes(j){
  const extras=j.calls.filter(c=>['review','challenge','arbitrate','consult'].includes(c.purpose)||['candidate2','judge'].includes(c.step));
  const revisions=j.events.filter(e=>e.kind==='revision_requested'||e.kind==='integration_retry').length;
  const confirmed=j.events.filter(e=>e.kind==='arbitrated'&&e.verdict==='UPHOLD').length+
    j.nodes.flatMap(s=>s.casebook||[]).filter(f=>!f.firstPassed&&f.status==='required').length;
  const findings=j.events.filter(e=>e.kind==='review_repair').length;
  return {extraCalls:extras.length,revisions,confirmed,reviewFindings:findings,firstPass:j.status==='SUCCEEDED'&&!revisions,
    identical:j.events.some(e=>e.kind==='duplicate_consensus'),observedCorrection:!!(confirmed||findings)};
}
function decide(plan,o,caps,history=[]){
  const similar=history.filter(j=>j.intent?.kind===plan.intent.kind&&j.intent.level===plan.intent.level&&
    j.status==='SUCCEEDED'&&j.nodes.length===1&&!j.options.code&&!j.options.repository&&!j.revision).slice(0,30);
  const checked=similar.filter(j=>j.calls.some(c=>c.purpose==='review'||c.purpose==='challenge'));
  const signals=checked.map(outcomes).filter(v=>v.observedCorrection).length;
  const hard=['high','xhigh'].includes(plan.intent.level);
  const explicit=o.review!==undefined||o.compete!==undefined||!!o.steps||!!o.repository||!!o.code||o.mode!=='auto'||o.challenge==='on';
  const one=plan.nodes.length===1&&plan.nodes[0].kind==='work';
  let reason=explicit?'configured':hard?'high_impact':'single_worker_sufficient';
  if(o.adaptive!==false&&!explicit&&one&&!hard&&checked.length>=8&&signals>=3&&signals*3>=checked.length){
    const primary=routes(caps,{allowDeepSeek:false}).filter(r=>r.state==='available');
    if(o.maxCalls>=2&&primary.length===2&&o.modelEvidence!=='confirmed'){
      plan.nodes[0].review=true;plan.minimumCalls=2;reason='repeated_review_findings';
    }else reason='optional_review_unavailable';
  }
  const review=plan.nodes.some(s=>s.review||s.code),multi=!one||review||o.challenge==='on';
  if(plan.nodes.some(s=>s.kind==='planner'))reason='needs_decomposition';
  const durations=similar.filter(j=>!!j.nodes[0].review===!!review&&j.updatedAt>=j.createdAt).map(j=>j.updatedAt-j.createdAt);
  return {reason,pattern:plan.nodes.some(s=>s.kind==='judge')?'competition':multi?'collaborative':'direct',
    reviewedSamples:checked.length,corrections:signals,minimumCalls:plan.minimumCalls,
    spareCalls:o.maxCalls-plan.minimumCalls,typicalMs:one?median(durations):null};
}
module.exports={decide,outcomes};
