'use strict';
const path=require('node:path'),fs=require('node:fs');
const {lock,directory,read,write,text,check}=require('../autonomy/files');
const {sha}=require('../autonomy/code');
function library(root){
  const dir=path.join(root,'shared'),file=path.join(dir,'skills.json');
  function list(){return fs.existsSync(file)?read(file):[];}
  function selected(ids=[]){
    if(!ids.length)return [];
    const rows=list();
    return ids.map(id=>{
      const skill=rows.find(s=>s.id===id);
      check(skill&&skill.state==='approved','SKILL_NOT_APPROVED');
      return {id:skill.id,name:skill.name,version:skill.version,instructions:skill.instructions};
    });
  }
  function update(action,args,job){
    check(args.project==='oma','PROJECT_NOT_ENABLED');
    directory(dir);const release=lock(file+'.lock');check(release,'SKILL_STORE_BUSY');
    try{
      const rows=list();let row;
      if(action==='proposeSkill'){
        const s=job?.nodes?.find(n=>n.id===args.step);
        check(job?.status==='SUCCEEDED'&&(job.options.repository?.project==='oma'||job.options.memory?.project==='oma')&&
          s?.status==='DONE'&&s.reviewResult?.verdict==='PASS'&&s.owner!==s.reviewResult.reviewer,'VERIFIED_STEP_REQUIRED');
        const name=text(args.name,60),instructions=text(args.instructions||
          ['工作方法',s.goal,...job.options.criteria].join('。'),1200);
        check(!/\b(?:token|password|cookie|secret|api[_-]?key)\s*[:=]|bearer\s+|[A-Z]:[\\/]|@|ghp_|github_pat_|PRIVATE KEY|sk-[\w-]{10,}/i.test(name+instructions),'PRIVATE_SKILL_TEXT');
        const version=Math.max(0,...rows.filter(s=>s.name===name).map(s=>s.version))+1;
        const id=sha(JSON.stringify([job.jobId,job.revision,args.step,name,instructions,version])).slice(0,20);
        row={id,project:'oma',name,version,instructions,state:'pending',createdAt:Date.now(),
          source:{jobId:job.jobId,step:s.id,revision:job.revision,reviewer:s.reviewResult.reviewer,tests:s.evidence?.results?.length}};
        rows.push(row);
      }else{
        row=rows.find(s=>s.id===args.skillId);
        check(row,'SKILL_NOT_FOUND');
        if(action==='approveSkill'){
          check(row.state==='pending','NOT_PENDING');
          for(const prev of rows.filter(s=>s.state==='approved'&&s.name===row.name)){
            check(prev.version<row.version,'OLDER_SKILL');prev.state='superseded';
          }
          row.state='approved';row.approvedAt=Date.now();
        }else row.state='retired';
      }
      write(file,rows);return row;
    }finally{release();}
  }
  return {list,selected,update};
}
module.exports={library};
