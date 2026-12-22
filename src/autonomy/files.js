'use strict';
const fs=require('node:fs'),path=require('node:path');
const {randomUUID}=require('node:crypto');
function fail(code){throw Object.assign(new Error(code),{code});}
function check(condition,code){if(!condition)fail(code);}
function keys(o,allowed,code='BAD_OPTIONS'){
  check(o&&typeof o==='object'&&!Array.isArray(o)&&Object.keys(o).every(k=>allowed.includes(k)),code);
}
function int(n,min,max){check(Number.isInteger(n)&&n>=min&&n<=max,'OUT_OF_RANGE');return n;}
function text(s,n=4000){check(typeof s==='string'&&s.trim()&&s.length<=n,'INVALID_TEXT');return s.trim();}
function directory(p){
  fs.mkdirSync(p,{recursive:true});
  check(fs.lstatSync(p).isDirectory(),'UNSAFE_DIRECTORY');
  return p;
}
function write(p,value){
  const tmp=p+'.'+randomUUID()+'.tmp';
  fs.writeFileSync(tmp,JSON.stringify(value),{flag:'wx',flush:true});
  try{fs.renameSync(tmp,p);}finally{if(fs.existsSync(tmp))fs.unlinkSync(tmp);}
}
function read(p){check(fs.lstatSync(p).isFile(),'UNSAFE_STATE');return JSON.parse(fs.readFileSync(p,'utf8'));}
function alive(pid){
  if(!Number.isSafeInteger(pid)||pid<1)return false;
  try{process.kill(pid,0);return true;}catch(e){return e.code!=='ESRCH';}
}
// Atomic link publishes a complete owner record. A dead owner can be reclaimed.
function lock(p){
  const id=randomUUID(),tmp=p+'.'+id;
  fs.writeFileSync(tmp,JSON.stringify({pid:process.pid,id}),{flag:'wx'});
  try{
    for(let i=0;i<3;i++){
      try{fs.linkSync(tmp,p);return ()=>{if(fs.existsSync(p)&&read(p).id===id)fs.unlinkSync(p);};}
      catch(e){
        if(e.code!=='EEXIST')throw e;
        let old;try{old=read(p);}catch{continue;}
        if(alive(old.pid))return null;
        // Only one reclaimer can create this name for an abandoned lease.
        const token=p+'.stale.'+old.id;
        try{fs.linkSync(tmp,token);}catch{continue;}
        try{if(fs.existsSync(p)&&read(p).id===old.id)fs.unlinkSync(p);}
        finally{fs.unlinkSync(token);}
      }
    }
    return null;
  }finally{fs.unlinkSync(tmp);}
}
module.exports={fail,check,keys,int,text,directory,write,read,alive,lock};
