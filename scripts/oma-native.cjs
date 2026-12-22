'use strict';
const api=require('../src/engineering/native');
const [action,profile,digest]=process.argv.slice(2);
(async()=>{
 const r=action==='approve'?api.approve(profile,digest):action==='list'?api.describe():
   action==='run'?await api.run({profile}):null;
 if(!r)throw Error('Use list, approve <profile> <digest>, or run <profile>');
 console.log(JSON.stringify(r,null,2));
 if(action==='run'&&r.status!=='PASS')process.exitCode=1;
})().catch(e=>{console.error(e.code||e.message);process.exitCode=1;});
