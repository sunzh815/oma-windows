'use strict';
const {promote,restore,status}=require('../src/engineering/deployment');
const [action,clone,commit]=process.argv.slice(2);
try{
  let result;
  if(action==='promote'&&clone&&commit)result=promote(require('node:path').resolve(clone),commit);
  else if(action==='restore')result=restore();
  else if(action==='status')result=status(undefined,true);
  else throw Error('Use status, promote <trusted-clone> <full-commit>, or restore');
  console.log(JSON.stringify(result,null,2));
}catch(e){console.error(e.code||e.message);process.exitCode=1;}
