'use strict';
// Operator-controlled profiles only. A coordinator can select a name, never a command or input path.
// A private copy and a clean environment isolate build products. Native programs still run as this user.
const fs=require('node:fs'),path=require('node:path');
const {spawn,execFileSync}=require('node:child_process');
const {sha}=require('../autonomy/code');
const {keys,check,lock,read,write,directory}=require('../autonomy/files');
const root=path.resolve(__dirname,'../..');
const tools=path.join(root,'work','ops-tools');
const settings=path.join(root,'work','project-memory','native.json');
const profiles=['node','typescript','python','gradle','android','flutter','web'];
function materialize(profile,store=settings){
  check(profiles.includes(profile),'CHECK_PROFILE');
  check(fs.existsSync(store),'NATIVE_DISABLED');
  const config=read(store),p=config.profiles?.[profile];
  check(p&&p.files&&Array.isArray(p.files)&&p.files.length&&p.files.length<=300,'CHECK_NOT_CONFIGURED');
  const files=[],names=new Set();
  let total=0;
  for(const f of p.files){
    check(typeof f==='string'&&/^(?:examples|src|scripts|tests|lib)\/[\w./-]+$/.test(f)&&
      !/(^|\/)(?:node_modules|\.|private|secrets?|credentials)(?:\/|$)/i.test(f)&&!f.includes('..'),'CHECK_PATH');
    let src=root;
    for(const part of f.split('/')){
      src=path.join(src,part);
      check(!fs.lstatSync(src).isSymbolicLink(),'CHECK_LINK');
    }
    const st=fs.lstatSync(src);
    check(st.isFile()&&st.nlink===1&&(total+=st.size)<=16*1024*1024,'CHECK_SIZE');
    const data=fs.readFileSync(src);
    const name=p.base?f.slice(p.base.length+1):f;
    check((!p.base||f.startsWith(p.base+'/'))&&name&&/^[\w.-]+(?:\/[\w.-]+)*$/.test(name)&&!names.has(name.toLowerCase()),'CHECK_SCOPE');
    names.add(name.toLowerCase());files.push({name,data});
  }
  const driver=profile==='web'?sha(fs.readFileSync(path.join(root,'scripts','oma-web-check.cjs'))):null;
  const {approved,...recipe}=p;
  const digest=sha(JSON.stringify([profile,recipe,config.tools,driver,sha(fs.readFileSync(__filename)),files.map(f=>[f.name,sha(f.data)])]));
  return {files,digest,approved:approved===digest,p,bin:config.tools||{}};
}
function describe(){
  if(!fs.existsSync(settings))return [];
  return profiles.map(profile=>{
    try{
      const {digest,approved}=materialize(profile);
      return {profile,digest,approved};
    }catch(e){return {profile,approved:false,reason:e.code||'CHECK_NOT_CONFIGURED'};}
  });
}
function approve(profile,digest){
  const config=read(settings),snap=materialize(profile);
  check(digest===snap.digest,'CHECK_DRIFT');
  config.profiles[profile].approved=digest;write(settings,config);
  return {profile,digest};
}
function invoke(file,args,cwd,env,ttl,log){
  check(ttl>0,'CHECK_TIMEOUT');
  check(typeof file==='string'&&path.isAbsolute(file)&&fs.existsSync(file),'CHECK_TOOL_MISSING');
  return new Promise((resolve,reject)=>{
    const proc=spawn(file,args,{cwd,env,windowsHide:true,shell:false,stdio:['ignore','pipe','pipe']});
    let timedOut=false,bytes=0;
    const data=chunk=>{if((bytes+=chunk.length)<160000)fs.appendFileSync(log,chunk);};
    proc.stdout.on('data',data);proc.stderr.on('data',data);
    const timer=setTimeout(()=>{
      timedOut=true;
      if(proc.pid&&process.platform==='win32'){
        try{execFileSync(path.join(process.env.SystemRoot,'System32/taskkill.exe'),['/T','/F','/PID',String(proc.pid)],{windowsHide:true,timeout:5000,stdio:'ignore'});}catch{proc.kill();}
      }else proc.kill();
    },ttl);
    proc.once('error',e=>{clearTimeout(timer);reject(e);});
    proc.once('close',code=>{clearTimeout(timer);resolve(timedOut?'CHECK_TIMEOUT':code===0?'PASS':'CHECK_FAILED');});
  });
}
async function run(spec){
  keys(spec,['profile']);const profile=spec.profile;
  const {files,digest,approved,p,bin}=materialize(profile);
  check(approved,'CHECK_NOT_APPROVED');
  const base=directory(path.join(root,'work','checks'));
  const release=lock(path.join(base,'native.lock'));check(release,'CHECK_BUSY');
  try{
    const out=fs.mkdtempSync(path.join(base,'n-')),cwd=directory(path.join(out,'project')),home=directory(path.join(out,'home'));
    const log=path.join(out,'build.log'),start=Date.now();
    for(const f of files){
      const to=path.join(cwd,f.name);
      directory(path.dirname(to));fs.writeFileSync(to,f.data,{flag:'wx'});
    }
    const env={SystemRoot:process.env.SystemRoot||'',windir:process.env.SystemRoot||'',TEMP:home,TMP:home,
      HOME:home,USERPROFILE:home,GRADLE_USER_HOME:path.join(home,'gradle'),APPDATA:home,LOCALAPPDATA:home,
      PATH:[path.dirname(process.execPath),path.join(process.env.SystemRoot||'/','System32')].join(path.delimiter),
      CI:'true',FLUTTER_SUPPRESS_ANALYTICS:'true',PYTEST_DISABLE_PLUGIN_AUTOLOAD:'1'};
    const steps=[];
    const add=(bin,args)=>steps.push([bin,args]);
    const dep=name=>path.join(tools,'node_modules',name);
    switch(profile){
      case 'node':{
        const tests=files.map(f=>f.name).filter(f=>/\.test\.c?js$/.test(f));
        check(tests.length>0,'CHECK_NO_TESTS');add(process.execPath,['--test',...tests]);break;
      }
      case 'typescript':
        check(fs.existsSync(dep('typescript/bin/tsc')),'CHECK_TOOL_MISSING');
        add(process.execPath,[dep('typescript/bin/tsc'),'--project','tsconfig.json','--noEmit']);
        if(p.entry){
          check(files.some(f=>f.name===p.entry&&/^[\w][\w.-]*\.ts$/.test(f.name)),'CHECK_ENTRY');
          add(process.execPath,['--experimental-strip-types',p.entry]);
        }break;
      case 'python':
        check(fs.existsSync(path.join(tools,'python','pytest')),'CHECK_TOOL_MISSING');
        add(bin.python,['-I','-S','-B','-c','import sys; sys.path.insert(0,sys.argv[1]); import pytest; sys.exit(pytest.main(["-q","-p","no:cacheprovider","-o","addopts="]))',path.join(tools,'python')]);break;
      case 'gradle':case 'android':
        if(bin.gradleHome)env.GRADLE_USER_HOME=bin.gradleHome;
        env.JAVA_HOME=bin.javaHome||'';env.ANDROID_HOME=bin.androidHome||'';
        check(bin.javaHome&&fs.existsSync(bin.gradleJar||''),'CHECK_TOOL_MISSING');
        add(path.join(bin.javaHome,'bin/java.exe'),['-jar',bin.gradleJar,'--no-daemon','--offline','--max-workers=2','--console=plain',...(profile==='android'?['testDebugUnitTest','assembleDebug']:['check'])]);break;
      case 'web':
        check(fs.existsSync(bin.browser||'')&&fs.existsSync(dep('playwright-core')),'CHECK_TOOL_MISSING');
        add(process.execPath,[path.join(root,'scripts','oma-web-check.cjs'),bin.browser,p.click||'',p.target,p.expected]);break;
      case 'flutter':{
        const flutter=bin.flutterRoot||'';
        check(path.isAbsolute(flutter)&&fs.existsSync(path.join(flutter,'bin/cache/flutter_tools.snapshot')),'CHECK_TOOL_MISSING');
        env.FLUTTER_ROOT=flutter;
        if(bin.gitDir)env.PATH+=path.delimiter+bin.gitDir;
        if(bin.pubCache)env.PUB_CACHE=bin.pubCache;
        for(const args of [['pub','get','--offline'],['analyze','--no-pub'],['test','--no-pub']])
          add(path.join(flutter,'bin/cache/dart-sdk/bin/dart.exe'),[path.join(flutter,'bin/cache/flutter_tools.snapshot'),...args]);
        break;
      }
    }
    const results=[];
    for(const [exe,args] of steps){
      const result=await invoke(exe,args,cwd,env,120000-(Date.now()-start),log);
      results.push(result);if(result!=='PASS')break;
    }
    const receipt={profile,digest,status:results.at(-1),results,durationMs:Date.now()-start,receipt:path.basename(out),
      screenshot:profile==='web'&&fs.existsSync(path.join(cwd,'result.png'))};
    write(path.join(out,'result.json'),receipt);return receipt;
  }finally{release();}
}
module.exports={describe,approve,run,materialize,profiles};
