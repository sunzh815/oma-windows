'use strict';
// The source repository is read-only. All Git bookkeeping belongs to a private local clone.
const path=require('node:path'),fs=require('node:fs');
const {execFileSync}=require('node:child_process');
const {randomUUID}=require('node:crypto');
const {check,keys,text,directory,write,read,fail}=require('../autonomy/files');
const {sha}=require('../autonomy/code');
const sourceFile=path.resolve(__dirname,'../../work/project-memory/sources.json');
const origin='https://github.com/sunzh815/oma-windows.git';
function git(cwd,args,options={}){
  const env={...process.env,GIT_TERMINAL_PROMPT:'0',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:process.platform==='win32'?'NUL':'/dev/null'};
  for(const key of Object.keys(env))if(/^GIT_(DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|CONFIG_(COUNT|KEY|VALUE|PARAMETERS))/.test(key))delete env[key];
  const cmd=['--no-pager','-c','core.hooksPath='+path.join(cwd,'.git','disabled-hooks'),'-c','core.autocrlf=false',
    '-c','core.longpaths=true','-c','core.fsmonitor=false','-c','protocol.allow=never','-c','protocol.file.allow=always',
    '-c','diff.external=','-C',cwd,...args];
  try{return execFileSync('git',cmd,{encoding:'utf8',env,windowsHide:true,stdio:['pipe','pipe','pipe'],timeout:35000,maxBuffer:3*1024*1024,...options});}
  catch(e){fail('GIT_'+args[0].toUpperCase().replaceAll('-','_')+'_FAILED');}
}
function relative(f){
  check(typeof f==='string'&&f.length<=152&&/^(?:src|lib)\/(?:[\w-]+\/)*[\w.-]+\.(c?js)$/.test(f)&&
    !f.includes('..')&&!/(^|\/)(?:node_modules|con|aux|nul|prn|lpt\d|com\d|credentials|secrets?|tokens?|private)(?:\/|\.|$)/i.test(f),'UNSAFE_MODULE_PATH');
  return f;
}
function validateCase(t){
  keys(t,['export','args','expected','throws']);
  check(t.export===undefined||typeof t.export==='string'&&/^[a-zA-Z_$][\w$]{0,64}$/.test(t.export)&&
    !['constructor','prototype','__proto__'].includes(t.export),'BAD_EXPORT');
  check(Array.isArray(t.args)&&Object.hasOwn(t,'expected')!==Object.hasOwn(t,'throws')&&
   (!Object.hasOwn(t,'throws')||['TypeError','RangeError','Error','SyntaxError'].includes(t.throws))&&JSON.stringify(t).length<=4096,'BAD_CASE');
  return t;
}
function validate(spec){
  keys(spec,['project','changes','support','integration']);
  check(spec.project==='oma','PROJECT_NOT_ENABLED');
  check(Array.isArray(spec.changes)&&spec.changes.length>=1&&spec.changes.length<=5,'CHANGE_COUNT');
  const files=new Set(),ids=new Set();
  function add(f){const k=relative(f).toLowerCase();check(!files.has(k),'FILE_CONFLICT');files.add(k);}
  for(const c of spec.changes){
    keys(c,['id','path','goal','tests','agent','model','thoughtLevel','create']);
    check(typeof c.id==='string'&&/^[a-z][a-z0-9_]{0,25}$/.test(c.id)&&!['integration','planner','judge','constructor'].includes(c.id)&&!ids.has(c.id),'BAD_CHANGE_ID');
    ids.add(c.id);add(c.path);text(c.goal,1800);
    check(c.create===undefined||typeof c.create==='boolean','BAD_CREATE');
    require('../autonomy/planner').member(c);
    check(Array.isArray(c.tests)&&c.tests.length>=1&&c.tests.length<=12,'TESTS_REQUIRED');
    c.tests.forEach(validateCase);
  }
  check(!Object.hasOwn(spec,'support')||Array.isArray(spec.support)&&spec.support.length<=8,'BAD_SUPPORT');
  (spec.support||[]).forEach(add);
  check(Array.isArray(spec.integration)&&spec.integration.length>=1&&spec.integration.length<=16,'INTEGRATION_REQUIRED');
  for(const test of spec.integration){
    const {path:f,...rest}=test;check(files.has(relative(f).toLowerCase()),'UNKNOWN_MODULE');validateCase(rest);
  }
  check(JSON.stringify(spec).length<=30000,'SPEC_TOO_LARGE');
  return spec;
}
function location(){
  const source=fs.existsSync(sourceFile)?read(sourceFile).omaRepository:undefined;
  return validateLocation(source??path.resolve(__dirname,'../..'));
}
function validateLocation(source){
  check(typeof source==='string'&&path.isAbsolute(source)&&fs.lstatSync(source).isDirectory()&&fs.existsSync(path.join(source,'.git'))&&
    fs.lstatSync(path.join(source,'.git')).isDirectory(),'INVALID_OMA_REPOSITORY');
  check(git(source,['remote','get-url','origin']).trim()===origin,'INVALID_OMA_REPOSITORY');return source;
}
function pin(o){
  validate(o);
  const source=location(),head=git(source,['rev-parse','--verify','HEAD^{commit}']).trim();
  check(/^[a-f0-9]{40,64}$/.test(head),'INVALID_BASE_REVISION');
  const pin=require('./deployment').readConfig().verifiedCommit;
  check(!pin||pin===head,'SOURCE_MOVED');return head;
}
function safeFile(root,rel,optional=false){
  let p=root;
  for(const name of rel.split('/')){
    p=path.join(p,name);
    if(optional&&!fs.existsSync(p))continue;
    const st=fs.lstatSync(p);check(!st.isSymbolicLink()&&(st.isDirectory()||st.isFile()&&st.nlink===1),'UNSAFE_CHECKOUT');
  }
  return p;
}
function prepare(dir,spec,head){
  const base=directory(path.resolve(dir,'repo')),clone=path.join(base,'source');
  if(!fs.existsSync(path.join(clone,'.git'))){
    const temp='copy-'+randomUUID();
    git(base,['clone','--no-local','--no-checkout','--single-branch','--no-tags','--',location(),temp]);
    fs.renameSync(path.join(base,temp),clone);
  }
  check(fs.lstatSync(clone).isDirectory()&&fs.lstatSync(path.join(clone,'.git')).isDirectory(),'INVALID_CHECKOUT');
  check(git(clone,['rev-parse','--verify',head+'^{commit}']).trim()===head,'SOURCE_MOVED');
  const entries=git(clone,['ls-tree','-r',head]).trim().split('\n');
  check(entries.length<12000&&entries.every(l=>/^100(?:644|755) blob /.test(l)),'UNSAFE_TREE');
  const files=entries.map(l=>l.split('\t')[1]);
  const modules={};
  for(const f of [...spec.changes.map(c=>c.path),...(spec.support||[])]){
    const create=spec.changes.some(c=>c.path===f&&c.create);
    check(create?!files.some(p=>p.toLowerCase()===f.toLowerCase()):files.includes(f),'MODULE_SCOPE_MISMATCH');
    const src=create?'':git(clone,['show',head+':'+f]);
    check(Buffer.byteLength(src)<=24576&&!/\0|-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:sk-|github_pat_|ghp_)[a-zA-Z0-9_-]{18,}/.test(src),'MODULE_NOT_EXPORTABLE');
    modules[f]=src;
  }
  check(Buffer.byteLength(JSON.stringify(modules))<=90000,'MODULES_TOO_LARGE');
  return {base,clone,head,modules,count:entries.length};
}
function checkout(repo,tag){
  const id=tag+'-'+randomUUID().slice(0,8),dir=path.join(repo.base,id);
  git(repo.clone,['worktree','add','--detach',dir,repo.head]);
  check(git(dir,['rev-parse','HEAD']).trim()===repo.head,'WORKTREE_DRIFT');
  return dir;
}
function edits(source,raw){
  let parsed;try{parsed=JSON.parse(require('../autonomy/planner').jsonText(raw));}catch{fail('INVALID_EDITS');}
  keys(parsed,['edits']);
  check(Array.isArray(parsed.edits)&&parsed.edits.length&&parsed.edits.length<=10,'INVALID_EDITS');
  let result=source.replaceAll('\r\n','\n');
  for(const e of parsed.edits){
    keys(e,['find','replace']);
    check(typeof e.find==='string'&&typeof e.replace==='string'&&e.find!==e.replace&&!e.replace.includes('\0'),'INVALID_EDIT');
    const find=e.find.replaceAll('\r\n','\n'),next=e.replace.replaceAll('\r\n','\n');
    if(!result&&!source&&!find)result=next;
    else{
      check(find.length&&result.includes(find)&&result.indexOf(find)===result.lastIndexOf(find),'NON_UNIQUE_EDIT');
      result=result.replace(find,()=>next);
    }
  }
  if(source.includes('\r\n'))result=result.replaceAll('\n','\r\n');
  check(result.trim()&&Buffer.byteLength(result)<=24576&&result!==source,'NO_VALID_CHANGE');
  return result;
}
function put(dir,f,src){
  const p=safeFile(dir,f,true);directory(path.dirname(p));safeFile(dir,f,true);
  fs.writeFileSync(p,src,{flag:fs.existsSync(p)?'w':'wx'});
  try{execFileSync(process.execPath,['--check',p],{cwd:dir,env:{},windowsHide:true,timeout:5000,stdio:'pipe'});}
  catch{fail('SYNTAX_ERROR');}
}
function diff(dir,paths){
  git(dir,['add','--',...paths]);
  const actual=git(dir,['diff','--cached','--name-only','--']).trim().split('\n');
  check(actual.length===paths.length&&paths.every(p=>actual.includes(p)),'UNEXPECTED_CHANGE');
  return git(dir,['diff','--cached','--no-ext-diff','--no-textconv','--binary','--']);
}
function stage(repo,f,source){
  const dir=checkout(repo,'step');
  put(dir,f,source);
  return {dir,patch:diff(dir,[f]),sha256:sha(source)};
}
function combine(repo,nodes){
  const dir=checkout(repo,'integrate');
  for(const n of nodes){
    const input=n.tree.patch;
    check(sha(n.output)===n.tree.sha256,'SOURCE_DRIFT');
    git(dir,['apply','--check','--index','-'],{input});
    git(dir,['apply','--index','-'],{input});
    const p=safeFile(dir,n.change.path);
    check(sha(fs.readFileSync(p))===n.tree.sha256,'PATCH_MISMATCH');
  }
  const modules={...repo.modules};
  for(const n of nodes)modules[n.change.path]=n.output;
  return {dir,modules};
}
function publish(repo,target,paths,tests,jobDir){
  const id=randomUUID();
  const testFile='tests/oma-regression-'+id.slice(0,8)+'.test.cjs';
  const script=["'use strict';","const test=require('node:test'),assert=require('node:assert/strict');",
    'const cases=JSON.parse('+JSON.stringify(JSON.stringify(tests))+');',
    "for(const [i,c] of cases.entries())test(c.path+' #'+i,()=>{",
    "  const m=require('../'+c.path),fn=c.export?m[c.export]:m;",
    "  assert.equal(typeof fn,'function');",
    "  if(c.throws)assert.throws(()=>fn(...c.args),{name:c.throws});",
    "  else assert.deepEqual(fn(...c.args),c.expected);","});",""].join('\n');
  check(!fs.existsSync(path.join(target.dir,testFile)),'TEST_EXISTS');
  put(target.dir,testFile,script);
  const files=[...paths,testFile],patch=diff(target.dir,files);
  const validation=checkout(repo,'check');
  git(validation,['apply','--check','--index','-'],{input:patch});
  git(validation,['apply','--index','-'],{input:patch});
  for(const f of files)check(sha(fs.readFileSync(safeFile(validation,f)))===sha(fs.readFileSync(safeFile(target.dir,f))),'BUNDLE_DRIFT');
  const syntax=syntaxCheck(repo,validation,files);
  const file=path.join(jobDir,'repo-'+id+'.patch');
  fs.writeFileSync(file,patch,{flag:'wx'});
  return {path:file,sha256:sha(patch),baseCommit:repo.head,files,testFile,staged:target.dir,verified:true,syntax};
}
function syntaxCheck(repo,dir,files){
  git(dir,['diff','--quiet','--no-ext-diff','--']);
  const names=p=>git(p,['ls-files','-z']).split('\0').filter(Boolean);
  const allowed=Object.fromEntries(files.map(f=>[f,sha(fs.readFileSync(safeFile(dir,f)))]));
  return require('./audit').verifyTree(repo,dir,names,allowed);
}
module.exports={location,validateLocation,git,validate,relative,validateCase,pin,prepare,edits,stage,combine,publish,syntaxCheck};
