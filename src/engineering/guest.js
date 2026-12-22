'use strict';
// This function is serialized as source and evaluated only in QuickJS.
// No host objects, Node bindings, test answers or host module loaders are passed.
function guest(modules,entry,exportName,params){
  const stringify=JSON.stringify,own=Object.hasOwn,cache=Object.create(null);
  function load(key){
    if(!own(modules,key))throw Error('not part of the declared source set');
    if(cache[key])return cache[key].exports;
    const module=cache[key]={exports:{}};
    const resolve=name=>{
      if(typeof name!=='string'||!/^\.{1,2}\//.test(name))throw Error('not a local dependency');
      const parts=key.split('/').slice(0,-1);
      for(const item of name.split('/')){
        if(item==='..'){if(!parts.length)throw Error();parts.pop();}
        else if(item&&item!=='.')parts.push(item);
      }
      const id=parts.join('/');
      return load(own(modules,id)?id:id+'.js');
    };
    const fn=new Function('module','exports','require','"use strict";\n'+modules[key]);
    fn(module,module.exports,resolve);return module.exports;
  }
  const m=load(entry),run=exportName?m[exportName]:m;
  if(typeof run!=='function')throw Error('invalid export');
  let value;
  try{value=run(...params);}catch(error){return stringify({throws:error?.name});}
  if(value===undefined||value?.then||typeof value==='function')throw Error();
  return stringify({expected:value},(key,v)=>{
    if(typeof v==='number'&&!Number.isFinite(v))throw Error();
    return v;
  });
}
function program(modules,t){
  const payload=JSON.stringify([modules,t.path,t.export||null,t.args]);
  return '('+guest.toString()+')(...JSON.parse('+JSON.stringify(payload)+'))';
}
module.exports={program};
