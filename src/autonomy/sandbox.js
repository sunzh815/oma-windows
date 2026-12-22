'use strict';
// Module text is evaluated only inside a fresh WASM runtime. No host callbacks or module loader.
const {getQuickJS}=require('./runtime/node_modules/quickjs-emscripten');
const {isDeepStrictEqual}=require('node:util');
const {parentPort,workerData}=require('node:worker_threads');
async function execute({source,tests,modules}){
  const q=await getQuickJS(),results=[];
  const started=Date.now();
  for(const [index,t] of tests.entries()){
    const rt=q.newRuntime();
    rt.setMemoryLimit(16*1024*1024);
    rt.setMaxStackSize(256*1024);
    const stop=Date.now()+350;
    rt.setInterruptHandler(()=>Date.now()>stop);
    const vm=rt.newContext();
    try{
      // Expected values stay on the host. Only arguments are visible to the guest.
      const program=modules?require('../engineering/guest').program(modules,t):'(function(){ "use strict"; const stringify=JSON.stringify; const module={exports:{}}; '+
        'const args=JSON.parse('+JSON.stringify(JSON.stringify(t.args))+');'+
        'const load=new Function("module","exports",'+JSON.stringify('"use strict";\n'+source)+'); load(module,module.exports);'+
        'const fn=module.exports; if(typeof fn!=="function") throw Error(); const value=fn(...args);'+
        'if(value && typeof value.then==="function")throw Error(); return stringify(value);})()';
      const res=vm.evalCode(program,'candidate.cjs',{type:'global'});
      if(res.error){res.error.dispose();results.push({index,passed:false,reason:Date.now()>=stop?'TIME_LIMIT':'COMPILE_OR_RUNTIME_ERROR'});continue;}
      const handle=res.value;
      try{
        const json=vm.typeof(handle)==='string'&&vm.getString(handle);
        const wanted=modules?(t.throws?{throws:t.throws}:{expected:t.expected}):t.expected;
        const ok=!!json&&json.length<=65536&&isDeepStrictEqual(JSON.parse(json),wanted);
        results.push({index,passed:ok,...(ok?{}:{reason:'RESULT_MISMATCH'})});
      }finally{handle.dispose();}
    }catch{results.push({index,passed:false,reason:'INVALID_RESULT'});break;}
    finally{vm.dispose();rt.dispose();}
  }
  return {passed:results.length===tests.length&&results.every(t=>t.passed),results,durationMs:Date.now()-started};
}
if(parentPort)execute(workerData).then(r=>parentPort.postMessage(r)).catch(()=>parentPort.postMessage({passed:false,reason:'ISOLATE_FAILED'}));
