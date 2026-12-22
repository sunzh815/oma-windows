'use strict';

const {eligible}=require('./agy-text-policy');
const {BASE,REVIEW}=require('../agents/integrations/antigravity/acp-adapter');
const {parseReviewResponse}=require('../workflow/tool-free-review');

const defaults=Object.freeze({maxRepairs:1,maxParallel:2,timeoutMs:300000});
const caps=Object.freeze({maxRepairs:2,maxParallel:3,timeoutMs:900000});
function fail(code,message,taskId){
  throw Object.assign(Error(message),{code,taskId});
}

function deliveryOptions(plan,policy){
  if(!Object.hasOwn(plan,'delivery'))return;
  const value=plan.delivery;
  if(!policy?.verifiedDelivery || !value || typeof value!=='object' || Array.isArray(value)
    || Object.keys(value).some(k=>!Object.hasOwn(defaults,k)&&k!=='resumeFrom')
    || Object.hasOwn(plan,'projectTest') || Object.hasOwn(plan,'projectOperations'))
    fail('INVALID_DELIVERY','Expected delivery options on a text plan.');
  const options={...defaults,...value};
  for(const key of Object.keys(defaults)){
    const min=key==='maxRepairs'?0:key==='timeoutMs'?1000:1;
    if(!Number.isInteger(options[key]) || options[key]<min || options[key]>caps[key])
      fail('INVALID_DELIVERY_BUDGET',key+' must be between '+min+' and '+caps[key]);
  }
  if(Object.hasOwn(value,'resumeFrom') &&
    (typeof value.resumeFrom!=='string'||!/^[a-zA-Z0-9_-]{1,128}$/.test(value.resumeFrom)))
    fail('INVALID_RESUME_SOURCE','Expected the runId of an earlier failed or cancelled delivery.');

  const targets=new Set();
  const owners=new Set();
  for(const t of plan.tasks){
    if(!/^[a-zA-Z0-9_-]{1,96}$/.test(t.taskId))
      fail('INVALID_DELIVERY_TASK_ID','Use a short alphanumeric identifier, dash or underscore.',t.taskId);
    if(t.role!=='reviewer'){
      if(!eligible(t)||!t.requires.includes('reasoning'))
        fail('DELIVERY_TEXT_ONLY','Only text owner/researcher tasks with reasoning are admitted.',t.taskId);
      if(t.role==='owner')owners.add(t.taskId);
      continue;
    }
    if(t.executionProfile!=='reviewer_safe' || !t.requires.includes('tool_free_review')
      || !t.requires.every(k=>BASE.includes(k)||REVIEW.includes(k))
      || t.workerContract || t.testContract || t.sessionContract || t.analysisContract
      || t.dependsOn?.length!==1 || t.dependsOn[0]!==t.reviewsTaskId
      || targets.has(t.reviewsTaskId))
      fail('DELIVERY_REVIEW_SCOPE','Use one reviewer_safe task depending only on its owner.',t.taskId);
    targets.add(t.reviewsTaskId);
  }
  if(require('./team-plan').teamOf(plan)&&plan.tasks.every(t=>t.role==='researcher'&&eligible(t)))return options;
  if(!owners.size || targets.size!==owners.size || [...owners].some(id=>!targets.has(id)))
    fail('DELIVERY_REVIEW_REQUIRED','Each owner requires exactly one independent reviewer. Use researcher only for intermediate inputs.');
  for(const t of plan.tasks){
    if(t.role==='researcher' && !plan.tasks.some(other=>other.dependsOn?.includes(t.taskId)))
      fail('UNREVIEWED_DELIVERABLE','Research must feed another task. Final deliverables require review.',t.taskId);
  }
  return options;
}

// A valid response to an RPC is not proof that the work passed inspection.
function assess(output,expected){
  const parsed=parseReviewResponse(output);
  const blocked=reason=>({verdict:'BLOCK',reason});
  if(!parsed.valid)return blocked('INVALID_REVIEW');
  const {verdict,acceptanceCriteria:checks,findings,summary}=parsed.value;
  if(!summary.trim() || !checks.length || checks.some(c=>!c.criterion.trim()||!c.reason.trim()))
    return blocked('INCOMPLETE_REVIEW');
  if(expected && (checks.length!==1 || checks[0].criterion.trim()!==expected.trim()))
    return blocked('REVIEW_CRITERION_MISMATCH');
  if(verdict==='BLOCK'||checks.some(c=>c.status==='BLOCK'))return blocked('REVIEW_BLOCKED');
  const failed=checks.some(c=>c.status==='FAIL')||findings.some(f=>['high','critical'].includes(f.severity));
  if(verdict==='PASS' && failed)return blocked('CONTRADICTORY_REVIEW');
  if(verdict==='NEEDS_FIX')return {verdict,reason:'REVIEW_NEEDS_FIX',feedback:{summary,findings,acceptanceCriteria:checks}};
  return {verdict:'PASS'};
}

module.exports={deliveryOptions,assess,defaults,caps};
