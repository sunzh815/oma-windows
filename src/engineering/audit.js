'use strict';
// Parse only. No checkout code, build scripts, dependency installers, or repository hooks run here.
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const {execFileSync}=require('node:child_process');
const {check}=require('../autonomy/files');
const {sha}=require('../autonomy/code');
const python=process.env.OMA_PYTHON||'';
const parser=[
  'import ast, json, sys',
  'files=json.load(sys.stdin.buffer)',
  'errors=[]',
  'for name,source in files.items():',
  ' try: ast.parse(source, filename=name)',
  ' except (ValueError, SyntaxError, RecursionError): errors.append(name)',
  'print(json.dumps(errors))'
].join('\n');
function audit(rows){
  const counts={javascript:0,python:0,json:0},issues=[],skipped=[];
  const py=Object.create(null);
  for(const [name,src] of Object.entries(rows)){
    try{
      if(/\.c?js$/i.test(name)){
        counts.javascript++;
        vm.compileFunction(src.replace(/^#![^\n]*/,''),
          ['module','exports','require','__filename','__dirname'],{filename:name});
      }else if(/\.json$/i.test(name)){counts.json++;JSON.parse(src);}
      else if(/\.py$/i.test(name))py[name]=src;
    }catch{issues.push(name);}
  }
  if(Object.keys(py).length){
    try{
      if(!path.isAbsolute(python)||!fs.existsSync(python))throw Error('PYTHON_UNAVAILABLE');
      const invalid=JSON.parse(execFileSync(python,['-I','-S','-B','-c',parser],{input:Buffer.from(JSON.stringify(py)),
        encoding:'utf8',timeout:12000,windowsHide:true,stdio:['pipe','pipe','pipe'],env:{SystemRoot:process.env.SystemRoot}}));
      counts.python=Object.keys(py).length;issues.push(...invalid);
    }catch{skipped.push(...Object.keys(py));}
  }
  return {counts,issues,skipped};
}
function verifyTree(repo,dir,getFiles,allowed){
  const paths=getFiles(dir);
  const current={},changed=[],before={};let bytes=0;
  for(const f of paths){
    check(!path.isAbsolute(f)&&!f.split(/[\\/]/).includes('..'),'BAD_TREE_ENTRY');
    const p=path.join(dir,f),st=fs.lstatSync(p);
    check(st.isFile()&&st.nlink===1&&st.size<4*1024*1024,'UNSAFE_CHECKOUT');
    bytes+=st.size;check(bytes<32*1024*1024,'TREE_TOO_LARGE');
    const data=fs.readFileSync(p);
    if(Object.hasOwn(allowed,f)){check(sha(data)===allowed[f],'TREE_DRIFT');changed.push(f);}
    if(!/\.(c?js|json|py)$/i.test(f))continue;
    const value=data.toString('utf8').replace(/^\uFEFF/,'');
    current[f]=value;
    if(!Object.hasOwn(allowed,f))before[f]=value;
    else if(repo.modules[f])before[f]=repo.modules[f];
  }
  check(changed.length===Object.keys(allowed).length,'MISSING_CHANGE');
  const initial=audit(before),final=audit(current);
  const introduced=final.issues.filter(f=>!initial.issues.includes(f)||changed.includes(f));
  const newlySkipped=final.skipped.filter(f=>!initial.skipped.includes(f)||changed.includes(f));
  check(!introduced.length&&!newlySkipped.length,'PROJECT_SYNTAX_FAILED');
  return {tracked:paths.length,...final,preexisting:initial.issues,addedErrors:introduced};
}
module.exports={audit,verifyTree};
