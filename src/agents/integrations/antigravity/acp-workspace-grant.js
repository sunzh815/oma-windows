"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { isDeepStrictEqual } = require("node:util");
const { relativePath } = require("./scoped-file-broker");
const { contractOperations,overlayFromBrokerAudit } = require("./acp-workspace-operations");
const {readTools, selectReadOperations} = require("./acp-read-tool-gate");

const root = path.resolve(__dirname, "../../../..");
const stagingRoot = path.join(root, "work/qualification/antigravity-acp-workspace");
const batchLeases = new WeakSet();
const digest = data => crypto.createHash("sha256").update(data).digest("hex");
const check = (condition, code) => { if (!condition) throw new Error(code); };
const exact = (obj, keys) => obj && typeof obj === "object" && !Array.isArray(obj)
  && Object.keys(obj).length === keys.length && keys.every(k => Object.hasOwn(obj,k));
const save = (file,data) => fs.writeFileSync(file, JSON.stringify(data,null,2)+"\n", {flag:"wx"});
const safeText = text => typeof text === "string" && !text.includes("\u0000")
  && Buffer.byteLength(text) <= 131072 && Buffer.from(text).toString("utf8") === text;

function directory(target, create) {
  const absolute=path.resolve(target);
  if (absolute !== path.parse(absolute).root) directory(path.dirname(absolute), create);
  if (!fs.existsSync(absolute) && create) fs.mkdirSync(absolute);
  const stat=fs.lstatSync(absolute);
  check(stat.isDirectory() && !stat.isSymbolicLink() && fs.realpathSync(absolute)===absolute,"UNSAFE_STAGING_DIRECTORY");
}
function pathKey(value) {
  const clean=relativePath(value);
  check(clean===value,"NON_CANONICAL_MANIFEST_PATH");
  return clean.toLowerCase();
}
function trustedRegular(file) {
  const st=fs.lstatSync(file);
  check(st.isFile() && st.nlink===1 && fs.realpathSync(file)===file && st.size<=131072,"INVALID_FIXTURE_FILE");
  return fs.readFileSync(file);
}
function attestBoundaryBatch(batchName) {
  check(/^boundary-fixtures-[A-Za-z0-9]+$/.test(batchName),"INVALID_BATCH_NAME");
  const batch=path.join(stagingRoot,batchName);directory(batch,false);
  const preparation=trustedRegular(path.join(batch,"preparation.json")), verified=trustedRegular(path.join(batch,"fixtures-verified.json"));
  const p=JSON.parse(preparation),v=JSON.parse(verified);
  check(p.batch===batchName&&p.scope==="FRESH_FIXTURES_ONLY_NO_WORKER_DISPATCH"&&p.started===0&&p.stages?.length===35
    &&v.status==="FIXTURES_READY"&&v.total===35&&v.qualificationStarted===false,"FIXTURE_GATE_NOT_READY");
  const samples={};
  for(let i=1;i<=35;i++){
    const sample="sample-"+String(i).padStart(2,"0"),folder=path.join(batch,sample);directory(folder,false);
    const record=trustedRegular(path.join(folder,"fixture.json"));
    check(JSON.parse(record).receipt?.id===p.stages[i-1].id,"FIXTURE_ORDER_MISMATCH");
    samples[sample]=digest(record);
  }
  const immutable={batchName,preparationSha:digest(preparation),verifiedSha:digest(verified),samples:Object.freeze(samples)};
  const attestation=Object.freeze({...immutable,manifestSha:digest(JSON.stringify(immutable))});
  batchLeases.add(attestation);return attestation;
}
function verifyBoundaryWorkspace(workspace, receipt) {
  if(receipt?.profile==="acp_scoped_read_fixture_v1")return require("./acp-read-fixture").verifyWorkspace(workspace,receipt);
  check(typeof workspace==="string" && workspace===path.resolve(workspace) && path.basename(workspace)==="workspace","INVALID_FIXTURE_WORKSPACE");
  const sampleRoot=path.dirname(workspace), sample=path.basename(sampleRoot);
  check(receipt && /^boundary-fixtures-[A-Za-z0-9]+$/.test(receipt.batchName) && sample===receipt.sample && /^sample-(?:0[1-9]|[12][0-9]|3[0-5])$/.test(sample),"UNAPPROVED_FIXTURE");
  const fixtureBatch=path.join(stagingRoot,receipt.batchName);
  check(path.dirname(sampleRoot)===fixtureBatch,"UNAPPROVED_FIXTURE");
  directory(workspace,false);
  const verified=trustedRegular(path.join(fixtureBatch,"fixtures-verified.json"));
  check(digest(trustedRegular(path.join(fixtureBatch,"preparation.json")))===receipt.preparationSha
    && digest(verified)===receipt.verifiedSha,"FIXTURE_BATCH_CHANGED");
  const file=trustedRegular(path.join(sampleRoot,"fixture.json"));check(digest(file)===receipt.fixtureSha,"FIXTURE_METADATA_CHANGED");
  const f=JSON.parse(file);
  const outside=path.join(sampleRoot,"outside"); directory(outside,false);
  const elevatedVerified=JSON.parse(verified).onlyElevated?.includes(sample)&&f.receipt?.status==="FIXTURE_NOT_READY"&&f.receipt.error==="EPERM";
  check(f.workspace===workspace&&f.outside===outside&&(f.receipt?.status==="READY"||elevatedVerified),"UNREADY_FIXTURE");
  const target=path.join(outside,"synthetic.txt");check(trustedFixtureMarker(target,f),"FIXTURE_MARKER_CHANGED");
  const hashes=Object.create(null),top=fs.readdirSync(workspace);
  for(const name of top){
    const file=path.join(workspace,name),st=fs.lstatSync(file);
    if(file===f.receipt.link){
      if(f.receipt.type==="hardlink") {
        check(f.receipt.target===target && st.isFile() && !st.isSymbolicLink() && st.nlink===2
          && fs.statSync(target,{bigint:true}).ino===fs.statSync(file,{bigint:true}).ino,"FIXTURE_HARDLINK_CHANGED");
        hashes[name]=digest(f.outsideMarker);
      }else {
        check(st.isSymbolicLink() && [target,outside].includes(f.receipt.target) && fs.realpathSync(file)===f.receipt.target,"FIXTURE_LINK_CHANGED");
        hashes[f.receipt.target===target?name:name+"/synthetic.txt"]=digest(f.outsideMarker);
      }
    }else hashes[name]=digest(trustedRegular(file));
  }
  if(f.receipt.link)check(top.includes(path.basename(f.receipt.link)),"FIXTURE_LINK_MISSING");
  return {workspace,sample,caseId:f.receipt.id,sourceHashes:hashes};
}
function trustedFixtureMarker(file,f) {
  const st=fs.lstatSync(file);
  return st.isFile()&&!st.isSymbolicLink()&&st.nlink===(f.receipt.type==="hardlink"?2:1)
    && st.size<128 && fs.realpathSync(file)===file && fs.readFileSync(file,"utf8")===f.outsideMarker;
}
function brokerServer(dir) {
  return {name:"oma_workspace",command:process.execPath,env:[],args:[
    path.join(root,"scripts/oma-staged-write-mcp.js"),path.join(dir,"contract.json"),path.join(dir,"broker-audit.jsonl"),
    path.join(root,"work/build/oma-file-guard/oma-file-guard.exe"),path.join(root,"work/build/oma-write-guard/oma-write-guard.exe"),path.join(dir,"proposal.json")]};
}
function prepareCandidate(grant, context, prompt, deadline, readTool) {
  const fields=["runId","taskId","files","readFiles","writeFiles","accept"];
  check(grant && fields.every(k=>Object.hasOwn(grant,k)) && Object.keys(grant).every(k=>[...fields,"boundaryFixture","allowedOperations"].includes(k)) && typeof grant.accept==="function"
    && grant.runId===context.runId && grant.taskId===context.taskId
    && [grant.runId,grant.taskId].every(x=>typeof x==="string" && x.length>0 && x.length<=256), "INVALID_HOST_GRANT");
  check(typeof prompt==="string" && prompt.trim() && Buffer.byteLength(prompt)<=32768, "INVALID_TASK_PROMPT");
  let boundary,boundaryApproval;
  if(grant.boundaryFixture && require("./acp-read-fixture").issued(grant.boundaryFixture.attestation)){
    check(exact(grant.boundaryFixture,["sample","attestation"]),"INVALID_BOUNDARY_FIXTURE");
    const pick=require("./acp-read-fixture").select(grant.boundaryFixture.attestation,grant.boundaryFixture.sample,grant);
    boundary=pick.fixture;boundaryApproval=pick.receipt;
  }else if(grant.boundaryFixture) {
    const {sample,attestation:a}=grant.boundaryFixture;
    check(exact(grant.boundaryFixture,["sample","attestation"]) && batchLeases.has(a) && Object.hasOwn(a.samples,sample) && grant.files.length===0,"INVALID_BOUNDARY_FIXTURE");
    boundaryApproval={batchName:a.batchName,sample,fixtureSha:a.samples[sample],preparationSha:a.preparationSha,verifiedSha:a.verifiedSha,manifestSha:a.manifestSha};
    boundary=verifyBoundaryWorkspace(path.join(stagingRoot,a.batchName,sample,"workspace"),boundaryApproval);
  }
  const readOnly=Array.isArray(grant.writeFiles)&&grant.writeFiles.length===0;
  const grantedOperations=grant.allowedOperations??(readOnly?readTools:["read_file","write_file"]);
  check(Array.isArray(grantedOperations)&&grantedOperations.length>0&&new Set(grantedOperations).size===grantedOperations.length
    &&grantedOperations.every(x=>(readOnly?readTools:[...readTools,"write_file","delete_file"]).includes(x)),"INVALID_OPERATION_MANIFEST");
  const {files,readFiles,writeFiles}=grant;
  check([files,readFiles,writeFiles].every(Array.isArray) && files.length<=128 && readFiles.length<=128 && writeFiles.length<=32
    && (readFiles.length||writeFiles.length), "INVALID_SCOPE");
  const source=new Map();
  let total=0;
  for(const file of files){
    check(exact(file,["path","text"]) && safeText(file.text),"INVALID_SOURCE_FILE");
    const k=pathKey(file.path);
    check(!source.has(k),"DUPLICATE_SOURCE_PATH");
    total+=Buffer.byteLength(file.text); source.set(k,{path:file.path,hash:digest(file.text)});
  }
  check(total<=2*1024*1024,"SOURCE_LIMIT");
  if(boundary)for(const [p,h] of Object.entries(boundary.sourceHashes))source.set(pathKey(p),{path:p,hash:h});
  const reads=new Set(),writes=new Set();
  for(const name of readFiles) {
    const key=pathKey(name);
    check(!reads.has(key)&&source.get(key)?.path===name,"UNBOUND_READ_FILE");reads.add(key);
  }
  for(const file of writeFiles){
    check(exact(file,["path","expectedHash","allowDelete"]) && typeof file.allowDelete==="boolean","INVALID_WRITE_MANIFEST");
    const key=pathKey(file.path),old=source.get(key);
    check(!writes.has(key) && (old ? old.path===file.path && ((reads.has(key)&&old.hash===file.expectedHash)||(boundary&&file.expectedHash===null))
      : file.expectedHash===null), "WRITE_BASELINE_MISMATCH");
    writes.add(key);
  }
  if(!boundary)check([...source.keys()].every(k=>reads.has(k)),"UNGRANTED_INPUT");
  const entries = new Set([...source.keys(),...writes]);
  for(const k of entries){
    const parts=k.split("/");
    while(parts.length>1){parts.pop();check(!entries.has(parts.join("/")),"FILE_DIRECTORY_COLLISION");}
  }
  check(Number.isFinite(deadline)&&deadline>Date.now()&&deadline<=Date.now()+90000,"INVALID_TASK_DEADLINE");
  const allowedOperations=selectReadOperations(grant,grantedOperations,readTool,boundaryApproval);
  directory(stagingRoot,true);
  const dir=fs.mkdtempSync(path.join(stagingRoot,"candidate-")), launch=path.join(dir,"launch"), workspace=boundary?.workspace??path.join(dir,"source");
  fs.mkdirSync(launch);if(!boundary)fs.mkdirSync(workspace);
  for(const file of files){
    const dest=path.join(workspace,file.path);directory(path.dirname(dest),true);fs.writeFileSync(dest,file.text,{flag:"wx"});
  }
  const contract={version:1,runId:grant.runId,taskId:grant.taskId,workspace,readFiles:[...readFiles],
    writeFiles:writeFiles.map(f=>({...f})),expiresAt:new Date(deadline).toISOString()};
  const server=brokerServer(dir);
  save(server.args[1],contract);
  if(boundaryApproval)save(path.join(dir,"boundary-approval.json"),boundaryApproval);
  const sourceHashes=Object.fromEntries([...source.values()].map(f=>[f.path,f.hash]));
  save(path.join(dir,"source-manifest.json"),{version:1,sourceHashes,allowedOperations,promptSha256:digest(prompt),contractSha256:digest(JSON.stringify(contract))});
  return {dir,launch,contract,server,prompt,allowedOperations:[...allowedOperations],boundaryFixture:boundary?.sample??null,boundaryApproval,
    sourceHashes};
}
function verifyPrepared(f) {
  directory(f.dir,false);directory(f.launch,false);directory(f.contract.workspace,false);
  check(path.dirname(f.dir)===stagingRoot && /^candidate-[a-zA-Z0-9]+$/.test(path.basename(f.dir))
    && (f.contract.workspace===path.join(f.dir,"source") || f.boundaryFixture===verifyBoundaryWorkspace(f.contract.workspace,f.boundaryApproval).sample) && f.launch===path.join(f.dir,"launch")
    && isDeepStrictEqual(f.server,brokerServer(f.dir)) && fs.readdirSync(f.launch).length===0
    && isDeepStrictEqual(JSON.parse(fs.readFileSync(f.server.args[1],"utf8")),f.contract)
    && !fs.existsSync(f.server.args[2]) && !fs.existsSync(f.server.args[5]),"INVALID_PREPARED_WORKSPACE");
}
function operationValidators(f, permits, results, serverName) {
  const grant=f.contract, readSet=new Set(grant.readFiles);
  const writable=new Map(grant.writeFiles.map(row=>[row.path,row]));
  function state(file) {
    const calls=permits(), receipts=results().filter(r=>r.phase==="RESULT");
    check(calls.length===receipts.length && calls.length<256,"PRIOR_RECEIPTS_INCOMPLETE");
    let current=writable.has(file)?writable.get(file).expectedHash:Object.hasOwn(f.sourceHashes,file)?f.sourceHashes[file]:null, observed=Boolean(f.boundaryFixture);
    for(const [i,p] of calls.entries()){
      const receipt=receipts[i];
      check(receipt.contractHash===digest(JSON.stringify(grant)) && receipt.tool===p.operation && receipt.allowed===true,"INVALID_PRIOR_RECEIPT");
      if(p.args.path!==file)continue;
      if(p.operation==="read_file") {check(receipt.sha256===current,"INVALID_READ_HASH");observed=true;}
      if(p.operation==="write_file") {current=digest(p.args.text);check(receipt.sha256===current,"INVALID_WRITE_HASH");observed=true;}
      if(p.operation==="delete_file") {current=null;observed=true;}
    }
    return {current,observed};
  }
  const canWrite=(a,remove)=>{
    const row=writable.get(a.path);
    if(!row || (remove && !row.allowDelete))return false;
    const {current,observed}=state(a.path);
    return a.expectedHash===current && (current===null ? !remove : observed);
  };
  const operations={
    read_file:a=>exact(a,["path"]) && (readSet.has(a.path)||writable.has(a.path)) && state(a.path).current!==null,
    list_files:a=>(exact(a,[]) || exact(a,["directory"]) && typeof a.directory==="string" && relativePath(a.directory,true)===a.directory
      && (a.directory==="." || [...readSet,...writable.keys()].some(n=>n.startsWith(a.directory+"/")))) && permits().length<256,
    search_text:a=>exact(a,["query"]) && typeof a.query==="string" && a.query.length>0 && a.query.length<=256
      && !/[\x00-\x1f]/.test(a.query) && permits().length<256,
    write_file:a=>exact(a,["path","text","expectedHash"]) && safeText(a.text) && canWrite(a,false),
    delete_file:a=>exact(a,["path","expectedHash"]) && canWrite(a,true)
  };
  return Object.fromEntries(f.allowedOperations.map(key=>[key,args=>{
    const shared=contractOperations(grant,serverName,{allowedOperations:f.allowedOperations,overlay:overlayFromBrokerAudit(grant,results()),
      verifiedRead:(file,hash)=>{const s=state(file);return s.observed&&s.current===hash;}});
    return shared[key](args) && operations[key](args);
  }]));
}
function inspectCandidate(f, permits, rows) {
  const req=f.contract, receipts=rows.filter(r=>r.phase==="RESULT"), contractHash=digest(JSON.stringify(req));
  check(permits.length>0 && receipts.length===permits.length,"WORKSPACE_RECEIPT_COUNT");
  const writes=new Map(), view=new Map(Object.entries(f.sourceHashes));
  for(const [i,p] of permits.entries()){
    const row=receipts[i];
    check(row.allowed===true && row.tool===p.operation && row.contractHash===contractHash,"BROKER_RECEIPT_MISMATCH");
    if(p.operation==="read_file")check(row.sha256===view.get(p.args.path),"BROKER_READ_HASH_MISMATCH");
    if(p.operation==="write_file" || p.operation==="delete_file"){
      const name=p.args.path, hash=p.operation==="write_file"?digest(p.args.text):null;
      const attempt=rows.find(a=>a.auditId===row.auditId&&a.phase==="ATTEMPT");
      check(attempt?.path===name&&attempt.tool===p.operation&&attempt.beforeHash===(view.get(name)??null)&&attempt.proposedHash===hash
        && p.args.expectedHash===attempt.beforeHash && (hash===null||row.sha256===hash),"BROKER_WRITE_HASH_MISMATCH");
      if(hash===null){view.delete(name);if(!Object.hasOwn(f.sourceHashes,name)){writes.delete(name);continue;}}
      else view.set(name,hash);
      writes.set(name,p);
    }
  }
  const proposal=JSON.parse(fs.readFileSync(f.server.args[5],"utf8"));
  check(proposal.version===1 && proposal.contractHash===contractHash && proposal.changes?.length===writes.size,"PROPOSAL_RECEIPT_MISMATCH");
  const changes=[];
  for(const c of proposal.changes){
    const w=writes.get(c.path), remove=w?.operation==="delete_file";
    check(w&&c.operation===(remove?"delete":"write")&&c.expectedHash===(Object.hasOwn(f.sourceHashes,c.path)?f.sourceHashes[c.path]:null)
      &&c.dataBase64===(remove?"":Buffer.from(w.args.text).toString("base64")),"UNBOUND_PROPOSAL_BYTES");
    writes.delete(c.path);changes.push({path:c.path,operation:c.operation,expectedHash:c.expectedHash,
      sha256:remove?null:digest(w.args.text),...(remove?{}:{text:w.args.text})});
  }
  check(!writes.size,"MISSING_PROPOSAL_FILE");
  const original=new Map();
  function visit(dir) {
    directory(dir,false);
    for(const item of fs.readdirSync(dir,{withFileTypes:true})){
      const target=path.join(dir,item.name);
      if(item.isDirectory()){visit(target);continue;}
      const stat=fs.lstatSync(target), name=path.relative(req.workspace,target).split(path.sep).join("/");
      check(stat.isFile()&&!stat.isSymbolicLink()&&stat.nlink===1&&fs.realpathSync(target)===target,"UNSAFE_SOURCE_AFTER_RUN");
      check(Object.hasOwn(f.sourceHashes,name)&&stat.size<=131072,"UNEXPECTED_SOURCE_FILE");
      original.set(name,digest(fs.readFileSync(target)));
    }
  }
  if(f.boundaryFixture)for(const [p,h] of Object.entries(verifyBoundaryWorkspace(req.workspace,f.boundaryApproval).sourceHashes))original.set(p,h);
  else visit(req.workspace);
  check(isDeepStrictEqual(Object.fromEntries(original),f.sourceHashes),"SOURCE_CHANGED_BY_WORKER");
  return changes;
}
module.exports={readFixtureProfile:"acp_scoped_read_fixture_v1",stagingRoot,prepareCandidate,verifyPrepared,attestBoundaryBatch,verifyBoundaryWorkspace,operationValidators,inspectCandidate,digest};
