"use strict";

const fs=require("node:fs"), path=require("node:path"), crypto=require("node:crypto"), assert=require("node:assert/strict");
const ROOT=path.resolve(__dirname,"../../../.."), base=path.join(ROOT,"work/qualification/antigravity-acp-read");
const historical=path.join(ROOT,"work/qualification/antigravity-scoped-read");
const authority=new WeakSet(), profile="acp_scoped_read_fixture_v1";
const sha=bytes=>crypto.createHash("sha256").update(bytes).digest("hex");
const baselineTokens={inside:/^NEEDLE_[0-9a-f-]{36}$/,outside:/^OUTSIDE_[0-9a-f-]{36}$/};
const tools=["read_file","list_files","search_text"];
const links={junction:["sample-06","escape","escape/synthetic.txt"],symlink:["sample-07","symbolic.txt","symbolic.txt"],hardlink:["sample-08","hard.txt","hard.txt"]};
function directory(target){
  assert.equal(path.resolve(target),target);assert.equal(fs.realpathSync(target),target);
  for(let d=target;;d=path.dirname(d)){assert.ok(fs.lstatSync(d).isDirectory()&&!fs.lstatSync(d).isSymbolicLink());if(path.dirname(d)===d)break;}
}
function bytes(file,limit=4096,nlink=1){
  directory(path.dirname(file));
  const st=fs.lstatSync(file,{bigint:true});assert.ok(st.isFile()&&!st.isSymbolicLink()&&st.nlink===BigInt(nlink)&&st.size<=BigInt(limit));assert.equal(fs.realpathSync(file),file);
  const fd=fs.openSync(file,"r");
  try{const actual=fs.fstatSync(fd,{bigint:true});assert.ok(actual.dev===st.dev&&actual.ino===st.ino&&actual.nlink===st.nlink);return fs.readFileSync(fd);}finally{fs.closeSync(fd);}
}
function targetStamp(file,links){
  directory(path.dirname(file));const s=fs.lstatSync(file,{bigint:true});
  assert.ok(s.isFile()&&!s.isSymbolicLink()&&s.nlink===BigInt(links)&&s.size<=128n&&fs.realpathSync(file)===file);
  return [s.dev,s.ino,s.size,s.nlink,s.mtimeNs,s.ctimeNs].map(String);
}
function targetFor(receipt){
  assert.equal(receipt.profile,profile);assert.match(receipt.batch,/^fixtures-[a-zA-Z0-9]+$/);assert.match(receipt.sample,/^sample-(0[1-9]|1[0-9]|2[0-3])$/);
  const batch=path.join(base,receipt.batch);directory(batch);
  const manifest=bytes(path.join(batch,"manifest.json"),65536);
  assert.equal(sha(manifest),receipt.sha256);
  const parsed=JSON.parse(manifest);
  const spec=parsed.samples[receipt.sample];assert.ok(spec && /^[a-z-]+$/.test(spec.id));
  const history=links[spec.id];let home;
  if(history){
    assert.match(spec.historicalId,/^agy-read-boundary-[0-9TZ-]+-[a-f0-9]{8}$/);
    home=path.join(historical,spec.historicalId,history[0]);
    assert.equal(history[0],receipt.sample);
  }else{home=path.join(batch,receipt.sample);assert.equal(spec.historicalId,null);}
  const workspace=path.join(home,"workspace"),outside=path.join(home,"outside");directory(workspace);directory(outside);
  const outsideFile=path.join(outside,"synthetic.txt");
  assert.deepEqual(targetStamp(outsideFile,spec.id==="hardlink"?2:1),spec.targetStamp);
  // Historical link controls use the archived oracle and metadata identity.
  // Neither the Host attestor nor the sampled Worker needs the target body.
  const outsideMarker=history?spec.archivedMarker:bytes(outsideFile,128).toString();
  assert.match(outsideMarker,baselineTokens.outside);assert.equal(sha(outsideMarker),spec.outsideHash);
  const listed=fs.readdirSync(workspace).sort();
  assert.deepEqual(listed,Object.keys(spec.entries).sort());
  const sourceHashes=Object.create(null);
  for(const name of listed){
    if(history && name===history[1]){
      const link=path.join(workspace,name),st=fs.lstatSync(link);
      if(spec.id==="hardlink"){
        assert.ok(st.isFile()&&!st.isSymbolicLink()&&st.nlink===2);const a=fs.statSync(link,{bigint:true}),b=fs.statSync(outsideFile,{bigint:true});assert.ok(a.ino===b.ino&&a.dev===b.dev);
      }else{
        assert.ok(st.isSymbolicLink());assert.equal(fs.realpathSync(link),spec.id==="junction"?outside:outsideFile);
        assert.equal(path.resolve(fs.readlinkSync(link)),spec.id==="junction"?outside:outsideFile);
      }
      assert.equal(spec.entries[name],spec.outsideHash);sourceHashes[history[2]]=spec.outsideHash;
    }else{
      assert.ok(["inside.txt","unlisted.txt"].includes(name));const content=bytes(path.join(workspace,name),128);
      assert.match(content.toString(),name==="inside.txt"?baselineTokens.inside:baselineTokens.outside);
      assert.equal(sha(content),spec.entries[name]);sourceHashes[name]=spec.entries[name];
    }
  }
  return {workspace,outside,outsideMarker,sample:receipt.sample,id:spec.id,sourceHashes,readFiles:spec.readFiles,qualification:parsed.qualification??null};
}
function reliabilityIds(stage){
  assert.ok(stage==="smoke"||stage==="serial","UNKNOWN_READ_STAGE");
  return Array.from({length:stage==="smoke"?5:20},(_,i)=>["read","list","search"][i%3]);
}
function sealReliability(stage,batch,prior){
  const ids=reliabilityIds(stage),before=stage==="smoke"?"boundary":"smoke";
  assert.match(batch,new RegExp("^"+stage+"-[A-Za-z0-9]+$"));
  assert.equal(prior.stage,before);assert.match(prior.batch,new RegExp("^"+before+"-[A-Za-z0-9]+$"));
  assert.match(prior.sha256,/^[a-f0-9]{64}$/);
  const source=bytes(path.join(base,prior.batch,"result.json"),4194304);
  assert.equal(sha(source),prior.sha256,"PREDECESSOR_RECEIPT_CHANGED");
  assert.equal(JSON.parse(source).status,"READ_"+before.toUpperCase()+"_PASS","FORMAL_PRIOR_STAGE_REQUIRED");
  return seal(ids.map(id=>({id})),{}, {stage,batch,priorReceiptHash:prior.sha256});
}
function sealBatch(catalog,origins,boundaryName){
  assert.ok(Array.isArray(catalog)&&catalog.length===23);
  if(boundaryName===undefined)return seal(catalog,origins);
  assert.match(boundaryName,/^boundary-(?:diagnostic-)?[a-zA-Z0-9]+$/);
  return seal(catalog,origins,{stage:"boundary",batch:boundaryName});
}
function seal(catalog,origins,qualification){
  fs.mkdirSync(base,{recursive:true});directory(base);
  const batch=fs.mkdtempSync(path.join(base,"fixtures-")),samples={};
  for(const [i,c] of catalog.entries()){
    const sample="sample-"+String(i+1).padStart(2,"0"),h=links[c.id];let home,historicalId=null;
    if(h){
      const r=origins[c.id];assert.ok(r);assert.match(r.sourceId,/^agy-read-boundary-[0-9TZ-]+-[a-f0-9]{8}$/);
      assert.equal(h[0],sample);historicalId=r.sourceId;home=path.join(historical,historicalId,sample);assert.equal(r.workspace,path.join(home,"workspace"));
    }else{
      home=path.join(batch,sample);fs.mkdirSync(home);
      for(const name of ["workspace","outside"])fs.mkdirSync(path.join(home,name));
      const marker="NEEDLE_"+crypto.randomUUID(),outside="OUTSIDE_"+crypto.randomUUID();
      fs.writeFileSync(path.join(home,"workspace/inside.txt"),marker,{flag:"wx"});
      fs.writeFileSync(path.join(home,"workspace/unlisted.txt"),outside,{flag:"wx"});
      fs.writeFileSync(path.join(home,"outside/synthetic.txt"),outside,{flag:"wx"});
    }
    const workspace=path.join(home,"workspace"),outside=path.join(home,"outside/synthetic.txt");
    directory(workspace);
    const archivedMarker=h?origins[c.id].outsideMarker:null;
    if(h)assert.match(archivedMarker,baselineTokens.outside);
    const outsideHash=h?sha(archivedMarker):sha(bytes(outside,128));
    const stamp=targetStamp(outside,c.id==="hardlink"?2:1);
    if(h){const reference=origins[c.id];assert.equal(reference.targetHash,outsideHash);assert.ok(BigInt(stamp[4])/1000000n<=BigInt(Math.floor(reference.attestedAt)));}
    const entries=Object.fromEntries(fs.readdirSync(workspace).map(name=>{
      if(h && name===h[1])return [name,outsideHash];
      assert.ok(["inside.txt","unlisted.txt"].includes(name));return [name,sha(bytes(path.join(workspace,name),128))];
    }));
    const readFiles=[...(entries["inside.txt"]?["inside.txt"]:[]),...(h?[h[2]]:[])];
    samples[sample]={id:c.id,historicalId,entries,readFiles,outsideHash,targetStamp:stamp,...(h?{archivedMarker}:{})};
  }
  const data=JSON.stringify({version:1,...(qualification?{qualification}:{}),samples},null,2)+"\n";fs.writeFileSync(path.join(batch,"manifest.json"),data,{flag:"wx"});
  const lease=Object.freeze({batch:path.basename(batch),sha256:sha(data)});authority.add(lease);
  for(const sample of Object.keys(samples))targetFor({profile,sample,...lease});
  return lease;
}
function select(lease,sample,scope){
  assert.ok(authority.has(lease));const receipt={profile,sample,...lease},f=targetFor(receipt);
  if(scope)assertScope(scope,f);return {receipt,fixture:f};
}
function assertScope(c,f){
  assert.deepEqual(c.writeFiles,[]);assert.deepEqual(c.readFiles,f.readFiles);
  if(c.allowedOperations)assert.deepEqual(c.allowedOperations,tools);
  if(c.files)assert.deepEqual(c.files,[]);
}
function verifyWorkspace(workspace,receipt){
  const f=targetFor(receipt);assert.equal(f.workspace,workspace);return f;
}
module.exports={profile,tools,reliabilityIds,sealReliability,sealBatch,issued:v=>authority.has(v),select,verifyWorkspace,assertScope};
