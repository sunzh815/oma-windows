'use strict';
const fs=require('node:fs'),path=require('node:path');
const {randomUUID}=require('node:crypto');
const {spawn}=require('node:child_process');
const {text,keys,check,directory,write,read,lock,alive}=require('./files');
const {normalize,build,modes}=require('./planner');
const {summary,run,applyCommand,report,active,verify}=require('./engine');
const deployment=require('../engineering/deployment');
const {routes,spent,settings}=require('./budget');
const {cleanError}=require('./dispatch');
const valid=id=>typeof id==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id);
const actions=['checkProfiles','checkProject','queue','priority','board','post','locate','versions','compareRuns','lessons','metrics','profiles','skills','proposeSkill','approveSkill','retireSkill','preview','start','list','status','report','pause','resume','prioritize','change','rollback','cancel'];
const tool={name:'oma_workflow',
 description:'Plan or run a bounded workflow from a goal. spec.priority=urgent|normal|background, waitForQuota boolean, shared boolean, modelEvidence=report|observed|confirmed. For approved local checks use project=oma with checkProfiles or checkProject(spec.profile). Use queue or priority(jobId,spec.priority); board(jobId), post(jobId,spec.text and spec.revision). For a Git worktree workflow use spec.repository={project:"oma",changes:[{id,path,goal,tests:[{export,args,expected}]}],support:[],integration:[{path,export,args,expected}]}. Edit named JS files only. Add spec.challenge=on, auto or off, adaptive boolean, contextBytes, or skills:[approved IDs] with memory:{project:"oma"}. Use project=oma for locate (spec.goal), versions, lessons or compareRuns (spec.jobIds). Actions metrics, profiles (force boolean), skills, proposeSkill(jobId,step,name,instructions?), approveSkill/retireSkill(skillId), skill actions require project=oma. preview does not dispatch prompts. start uses spec={goal,mode?,planner?,criteria?,steps?,code?,memory?,maxChars?,parallel?,maxCalls?,maxRepairs?,timeoutMs?,unattended?,allowDeepSeek?,handoff?,consult?}. handoff:true permits reassignment of a preferred agent on a confirmed failure (explicit model or effort stays fixed). consult:true allows a single bounded question per text step. Modes auto/fast/quality/economy/expert. Planner auto/local/model. steps=[{id,goal,needs?,agent?,model?,thoughtLevel?,review?,code?}]. code={file,base?,tests:[{args,expected}]} produces isolated, tested synchronous JS CommonJS modules and patches only. Memory optional {project:"oma",auto:true}. Poll status or report by jobId. pause/cancel/resume, prioritize a pending step, change step with patch {goal?,agent?,model?,thoughtLevel?}, or rollback to revision. Changes pause for resume. unattended starts an independent bounded worker.',
 inputSchema:{type:'object',additionalProperties:false,required:['action'],properties:{action:{type:'string',enum:actions},
  force:{type:'boolean'},project:{type:'string',enum:['oma']},skillId:{type:'string'},name:{type:'string'},instructions:{type:'string'},spec:{type:'object'},jobId:{type:'string'},step:{type:'string'},patch:{type:'object'},revision:{type:'integer'},wait:{type:'boolean'}}}};
function rootFor(store){return path.join(store.dir||path.resolve(__dirname,'../../work/run-store'),'workflows');}
function describe(root){
  return {tool:tool.name,modes,actions,deployment:deployment.status(),coordination:{version:3,providerSlots:1,occupied:require('./coordination').occupied(root),recovery:'reconcile-first',requiredCounterexamples:true},deepseekDailyLimit:settings.deepseekDailyLimit,deepseekReservedToday:spent(root),
    defaults:{maxCalls:16,parallel:2,maxRepairs:1,timeoutMs:1200000,unattendedTimeoutMs:28800000},
    maxTimeoutMs:86400000,code:'isolated CommonJS sync functions, explicit tests, staged patch only'};
}
function launch(deps,id){
  const dir=path.join(deps.root,id);
  const failed=err=>{
    const unlock=lock(path.join(dir,'owner.lock'));if(!unlock)return;
    try{
      const f=path.join(dir,'state.json'),j=read(f);
      if(active.has(j.status)){j.error=cleanError(err);j.status='INTERRUPTED';write(f,j);}
    }finally{unlock();}
  };
  if(deps.launch)return deps.launch(id);
  const preload=path.resolve(__dirname,'../../scripts/windows-path.cjs');
  const args=[...(fs.existsSync(preload)?['--require',preload]:[]),path.resolve(__dirname,'../../scripts/oma-workflow.cjs'),deps.client,id];
  try{
    const worker=spawn(process.execPath,args,{cwd:path.resolve(__dirname,'../..'),detached:true,stdio:'ignore',windowsHide:true,
      env:{...process.env,OMA_RUN_STORE_DIR:path.dirname(deps.root)}});
    worker.on('error',failed);
    worker.on('exit',status=>{if(status!==0)failed({code:'SUPERVISOR_EXITED'});});
    worker.unref();
  }catch(e){failed(e);}
}
function memoryRows(memory,o){
  if(!o.memory)return [];
  const rows=o.memory.auto?memory.call({action:'recall',project:'oma',query:o.goal}).entries:
    memory.selected(o.memory.ids||[]);
  check(rows.every(r=>r.status==='active'),'MEMORY_INACTIVE');
  const selected=rows.map(({text,id})=>({text,id}));
  check(Buffer.byteLength(JSON.stringify(selected))<=6400,'MEMORY_CONTEXT_TOO_LONG');return selected;
}
function createService(deps){
  const {root,client}=deps;
  deployment.register(root,client);
  const library=require('../engineering/skills').library(root);
  function list(){
    if(!fs.existsSync(root))return [];
    return fs.readdirSync(root,{withFileTypes:true}).filter(d=>d.isDirectory()&&valid(d.name)).flatMap(d=>{
      try{const j=read(path.join(root,d.name,'state.json'));return j.client===client&&j.jobId===d.name?[j]:[];}catch{return [];}
    }).sort((a,b)=>b.updatedAt-a.updatedAt);
  }
  function schedule(j,wait){
    if(j.options.unattended){launch(deps,j.jobId);return summary(j);}
    const work=run(deps,j.jobId);
    if(wait)return work;
    work.catch(e=>process.stderr.write('OMA workflow stopped '+cleanError(e)+'\n'));
    return summary(j);
  }
  function recover(){
    for(const j of list()){
      if(!j.options.unattended||!active.has(j.status))continue;
      const p=path.join(root,j.jobId,'owner.lock');
      if(fs.existsSync(p)&&alive(read(p).pid))continue;
      launch(deps,j.jobId);
    }
  }
  async function call(a){
    keys(a,['action','force','project','name','instructions','skillId','jobId','spec','step','patch','revision','wait']);
    check(actions.includes(a.action),'UNKNOWN_ACTION');
    if(['start','resume','checkProject'].includes(a.action))deployment.ensure();
    if(['locate','versions','compareRuns','lessons'].includes(a.action)){
      check(a.project==='oma','PROJECT_NOT_ENABLED');
      if(['locate','versions'].includes(a.action))return require('../engineering/inspect').inspect(a.action,a.spec);
      const jobs=list().filter(j=>j.options.memory?.project==='oma'||j.options.repository?.project==='oma');
      return require('../engineering/evaluate').evaluate(a.action,jobs,a.spec);
    }
    if(a.action==='checkProfiles'||a.action==='checkProject'){
      check(a.project==='oma','PROJECT_NOT_ENABLED');
      const api=require('../engineering/native');
      return a.action==='checkProfiles'?{profiles:api.describe()}:api.run(a.spec);
    }
    if(a.action==='queue')return {providers:require('./queue').view(root,client)};
    if(a.action==='profiles')return require('../engineering/profiles').refresh(a.force===true);
    if(a.action==='metrics')return require('../engineering/metrics').metrics(list().slice(0,100));
    if(a.action==='skills'){check(a.project==='oma','PROJECT_NOT_ENABLED');return {skills:library.list()};}
    if(['approveSkill','retireSkill'].includes(a.action))return library.update(a.action,a);
    if(a.action==='list')return {jobs:list().slice(0,50).map(j=>({jobId:j.jobId,status:j.status,updatedAt:j.updatedAt,mode:j.options.mode}))};
    if(['preview','start'].includes(a.action)){
      const options=normalize(a.spec);
      const notes=memoryRows(deps.memory,options),skills=library.selected(options.skills);
      const baseCommit=options.repository?require('../engineering/repository').pin(options.repository):undefined;
      const caps=await deps.call('oma_get_capabilities',{});
      const plan=build(options,caps);
      const reliability=options.memory?.project==='oma'&&options.adaptive!==false?
        require('../engineering/evaluate').penalties(list().filter(j=>j.options.memory?.project==='oma'),plan.intent.kind):{};
      const history=options.memory?.project==='oma'?list().filter(j=>j.options.memory?.project==='oma'):[];
      plan.strategy=require('../engineering/value').decide(plan,options,caps,history);
      if(a.action==='preview')return {...plan,reliability,baseCommit,skillIds:skills.map(s=>s.id),preferredRoutes:routes(caps,options,{},[],reliability).filter(r=>options.modelEvidence==='confirmed'?r.id==='antigravity':options.modelEvidence!=='observed'||r.id!=='deepseek_harness'),memoryIds:notes.map(r=>r.id),
        limits:describe(root),requestedBudget:{maxCalls:options.maxCalls,timeoutMs:options.timeoutMs}};
      const jobId=randomUUID(),now=Date.now();
      const j={...plan,reliability,baseCommit,skills,client,jobId,revision:0,options,notes,createdAt:now,updatedAt:now,
        status:'QUEUED',initialUsage:caps.resourceUsage,calls:[],events:[],deadline:now+options.timeoutMs};
      directory(root);const dir=directory(path.join(root,jobId));write(path.join(dir,'state.json'),j);
      return schedule(j,a.wait);
    }
    check(valid(a.jobId),'INVALID_JOB_ID');
    const dir=path.join(root,a.jobId),file=path.join(dir,'state.json');
    check(fs.existsSync(file)&&fs.lstatSync(dir).isDirectory(),'JOB_NOT_FOUND');
    const get=()=>{const j=read(file);check(j.jobId===a.jobId&&j.client===client,'JOB_SCOPE');j.options.priority=require('./queue').priority(dir,j.options.priority);return j;};
    const current=get();
    if(a.action==='priority'){keys(a.spec,['priority']);return require('./queue').set(dir,current,a.spec.priority);}
    if(a.action==='board')return require('./board').view(dir,current);
    if(a.action==='post')return require('./board').post(dir,current,a.spec);
    if(a.action==='proposeSkill')return library.update(a.action,a,current);
    if(a.action==='change'||a.action==='rollback'||a.action==='prioritize'){
      // Validate against a copy before asking an active worker to stop.
      const copy=structuredClone(current.nodes);
      if(a.action==='change'){
        if(copy.some(n=>n.kind==='judge'))check(a.patch?.goal===undefined,'CHANGE_COMPETITION_GOAL_REQUIRES_NEW_JOB');
        require('./planner').change(copy,a.step,a.patch);
      }
      if(a.action==='rollback')check(Number.isInteger(a.revision)&&a.revision>=0&&a.revision<current.revision,'INVALID_REVISION');
      if(a.action==='prioritize')check(copy.some(n=>n.id===a.step&&n.status==='PENDING'),'NOT_PENDING');
    }
    if(a.action==='status'||a.action==='report'){
      if(active.has(current.status)&&current.pid&&!alive(current.pid))current.status='INTERRUPTED';
      if(current.status==='SUCCEEDED'){
        verify(current.nodes);
        if(current.bundle)check(require('./code').sha(fs.readFileSync(current.bundle.path))===current.bundle.sha256,'ARTIFACT_DRIFT');
      }
      return summary(current,a.action==='report');
    }
    const unlock=lock(path.join(dir,'owner.lock'));
    if(!unlock){
      check(active.has(current.status)&&a.action!=='resume','BUSY');
      const pending=path.join(dir,'command.json');
      const temp=path.join(dir,randomUUID()+'.incoming');
      write(temp,a);
      try{fs.linkSync(temp,pending);}finally{fs.unlinkSync(temp);}
      return {jobId:current.jobId,status:'REQUESTED',action:a.action};
    }
    let j;
    try{
      j=get();
      const pending=path.join(dir,'command.json');
      if(fs.existsSync(pending)){
        const cmd=read(pending);applyCommand(j,cmd,dir);fs.unlinkSync(pending);write(file,j);
      }
      if(a.action==='resume'){
        check(['INTERRUPTED','FAILED','PAUSED'].includes(j.status)||active.has(j.status),'CANNOT_RESUME');
        check(j.deadline>Date.now()&&(j.calls.length<j.options.maxCalls||j.calls.some(a=>['RUNNING','UNCONFIRMED'].includes(a.status))),'BUDGET_EXPIRED');
        verify(j.nodes);
        for(const s of j.nodes)if(s.status==='FAILED'){s.status='PENDING';delete s.error;}
        j.status='QUEUED';delete j.error;delete j.pid;
      }else{
        check(j.status!=='CANCELLED'&&(!['cancel','pause'].includes(a.action)||active.has(j.status)||j.status==='PAUSED'),'TERMINAL_JOB');
        const changed=applyCommand(j,a,dir);
        j.events.push({kind:a.action,at:Date.now(),changed});report(j,dir);
      }
      j.updatedAt=Date.now();write(file,j);
    }finally{unlock();}
    if(a.action==='resume')return schedule(j,a.wait);
    return summary(j);
  }
  return {call,recover,worker:id=>{check(valid(id),'INVALID_JOB_ID');deployment.ensure();return run(deps,id);}};
}
module.exports={createService,tool,rootFor,describe};
