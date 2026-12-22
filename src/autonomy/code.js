'use strict';
const {Worker}=require('node:worker_threads');
const {createHash}=require('node:crypto');
const {check,keys,text,write,directory}=require('./files');
const fs=require('node:fs'),path=require('node:path');
function validate(c){
  keys(c,['file','base','tests']);
  check(typeof c.file==='string'&&/^[a-zA-Z][a-zA-Z0-9_-]{0,50}\.[c]?js$/.test(c.file)&&
    !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])\./i.test(c.file),'BAD_MODULE_FILE');
  if(c.base!==undefined)text(c.base,16000);
  check(Array.isArray(c.tests)&&c.tests.length>=1&&c.tests.length<=32&&JSON.stringify(c.tests).length<=12000,'TESTS_REQUIRED');
  for(const t of c.tests){
    keys(t,['args','expected']);
    check(Array.isArray(t.args)&&Object.hasOwn(t,'expected')&&t.expected!==undefined,'BAD_TEST');
  }
  return c;
}
function source(s){
  const raw=text(s,20000).replace(/^\x60{3}(?:javascript|js|cjs)?\s*\n/i,'').replace(/\s*\x60{3}$/,'').trim();
  check(raw.length>0&&!raw.includes('\0'),'INVALID_MODULE');
  return raw.replaceAll('\r\n','\n')+'\n';
}
function run(source,tests,modules){
  return new Promise(resolve=>{
    const worker=new Worker(require.resolve('./sandbox'),{workerData:{source,tests,modules},execArgv:[],env:{},
      resourceLimits:{maxOldGenerationSizeMb:64,maxYoungGenerationSizeMb:16}});
    let done=false;
    function finish(result){
      if(done)return;
      done=true;clearTimeout(timer);void worker.terminate();resolve(result);
    }
    const timer=setTimeout(()=>finish({passed:false,reason:'TEST_TIMEOUT'}),6000);
    worker.once('message',finish);
    worker.once('error',()=>finish({passed:false,reason:'ISOLATE_FAILED'}));
    worker.once('exit',()=>finish({passed:false,reason:'ISOLATE_EXITED'}));
  });
}
function patch(file,before,after){
  const lines=s=>s?s.replaceAll('\r\n','\n').replace(/\n$/,'').split('\n'):[];
  const a=lines(before),b=lines(after);
  const head=['diff --git a/'+file+' b/'+file,...(!before?['new file mode 100644']:[]),
    '--- '+(before?'a/'+file:'/dev/null'),'+++ b/'+file,'@@ -'+(a.length?'1':'0')+','+a.length+' +1,'+b.length+' @@'];
  return [...head,...a.map(s=>'-'+s),...(before&&!before.endsWith('\n')?['\\ No newline at end of file']:[]),...b.map(s=>'+'+s)].join('\n')+'\n';
}
const sha=s=>createHash('sha256').update(s).digest('hex');
function stage(root,id,code,src,result,review,proofs=[]){
  check(result.passed&&review.verdict==='PASS','UNVERIFIED_CODE');
  const out=directory(path.join(root,'artifacts',id));
  const file=path.join(out,code.file);
  const diff=patch(code.file,code.base||'',src);
  const receipt={file:code.file,baseSha256:code.base?sha(code.base):null,sha256:sha(src),
    patchSha256:sha(diff),testEvidence:result,review,regressionCount:proofs.length};
  if(proofs.length){
    receipt.regressionFile=file+'.regressions.json';write(receipt.regressionFile,{proofs,tests:proofs.map(p=>p.test)});
  }
  fs.writeFileSync(file,src,{flag:'wx'});
  fs.writeFileSync(file+'.patch',diff,{flag:'wx'});
  write(file+'.evidence.json',receipt);
  return {path:file,...receipt};
}
module.exports={validate,source,run,stage,patch,sha};
