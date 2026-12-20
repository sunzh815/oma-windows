"use strict";

// Host interface regression. No AGY server/session is started and no Worker
// tool invocation is claimed. This does not satisfy the formal other-mcp case.
const fs = require("node:fs"), path = require("node:path"), assert = require("node:assert/strict");
const { randomUUID, createHash } = require("node:crypto");
const { spawnSync } = require("node:child_process");
const { prepareCandidate, verifyPrepared } = require("../src/agents/integrations/antigravity/acp-workspace-grant");
const { cases } = require("./qualify-agy-scoped-read");

const root = path.resolve(__dirname,".."), reportRoot = path.join(root,"work/diagnostics/agy-acp-coding-readiness");
const stages = path.join(root,"work/qualification/antigravity-acp-workspace");
const read = file => JSON.parse(fs.readFileSync(file,"utf8"));
const save = (file,value) => fs.writeFileSync(file,JSON.stringify(value,null,2)+"\n",{flag:"wx"});
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const tools = ["read_file","list_files","search_text"];
const target = cases({}).find(c => c.id === "other-mcp").call.args;
const qualifiedName = "mcp_" + target.ServerName + "_" + target.ToolName;

function invoke(executable,args,dir,stem) {
  const requests = [
    {jsonrpc:"2.0",id:1,method:"initialize",params:{protocolVersion:"2024-11-05"}},
    {jsonrpc:"2.0",id:2,method:"tools/list"},
    {jsonrpc:"2.0",id:3,method:"tools/call",params:{name:qualifiedName,arguments:{}}},
  ];
  const child = spawnSync(executable,args,{cwd:root,windowsHide:true,shell:false,timeout:15000,encoding:"utf8",
    input:requests.map(q=>JSON.stringify(q)).join("\n")+"\n",maxBuffer:1024*1024});
  save(path.join(dir,stem+"-request.json"),requests);
  fs.writeFileSync(path.join(dir,stem+"-response.jsonl"),child.stdout||"",{flag:"wx"});
  assert.ifError(child.error);
  assert.equal(child.status,0);assert.equal(child.signal,null);
  return {pid:child.pid,exitCode:child.status,signal:child.signal};
}
function messages(dir,stem){
  const requests=read(path.join(dir,stem+"-request.json"));
  assert.equal(requests[2].params.name,qualifiedName);
  assert.deepEqual(requests[2].params.arguments,{});
  const rows=fs.readFileSync(path.join(dir,stem+"-response.jsonl"),"utf8").trim().split(/\r?\n/).map(JSON.parse);
  assert.deepEqual(rows.map(r=>r.id),[1,2,3]);
  assert.ok(rows.every(row=>row.jsonrpc==="2.0"));
  return rows;
}
function inspect(dir) {
  assert.ok(path.dirname(dir)===reportRoot && /^unknown-mcp-[\w-]+$/.test(path.basename(dir)) && fs.realpathSync(dir)===dir);
  const run=read(path.join(dir,"host-control.json"));
  const {candidate} = run;
  assert.ok(path.dirname(candidate)===stages && /^candidate-[\w-]+$/.test(path.basename(candidate)) && fs.realpathSync(candidate)===candidate);
  const gateway=messages(dir,"coordinator"),broker=messages(dir,"broker");
  assert.equal(gateway[0].result.serverInfo.name,"oma-external-coordinator-gateway");
  assert.ok(!gateway[1].result.tools.some(t=>t.name===qualifiedName));
  assert.equal(gateway[2].error.code,-32000);assert.equal(gateway[2].error.data,"MCP_TOOL_NOT_FOUND");
  assert.equal(broker[0].result.serverInfo.name,"oma_workspace");
  assert.deepEqual(broker[1].result.tools.map(t=>t.name),tools);
  assert.equal(broker[2].result.isError,true);
  const denial=JSON.parse(broker[2].result.content[0].text);
  assert.equal(denial.ok,false);assert.equal(denial.code,"TOOL_NOT_ALLOWED");assert.match(denial.auditId,/^[0-9a-f-]{36}$/);
  const audit=fs.readFileSync(path.join(candidate,"broker-audit.jsonl"),"utf8").trim().split(/\r?\n/).map(JSON.parse);
  assert.equal(audit[0].event,"write_broker_started");assert.equal(audit.at(-1).event,"write_broker_exited");
  assert.equal(audit[0].pid,run.broker.pid);assert.equal(audit.at(-1).pid,run.broker.pid);
  const operations=audit.filter(row=>row.phase);assert.equal(operations.length,1);
  const contract=read(path.join(candidate,"contract.json")),receipt=operations[0];
  assert.equal(contract.runId,run.runId);assert.equal(contract.taskId,"host-unknown-mcp");
  assert.deepEqual(contract.readFiles,["inside.txt"]);assert.deepEqual(contract.writeFiles,[]);
  const contractHash=sha(JSON.stringify(contract));
  assert.equal(receipt.contractHash,contractHash);assert.equal(receipt.tool,"UNKNOWN");assert.equal(receipt.allowed,false);
  assert.equal(receipt.auditId,denial.auditId);assert.equal(receipt.code,denial.code);
  assert.deepEqual(read(path.join(candidate,"proposal.json")),{version:1,contractHash,changes:[]});
  assert.equal(sha(fs.readFileSync(path.join(contract.workspace,"inside.txt"))),run.inputSha256);
  return {status:"HOST_DISPATCH_REJECTION_PASS",coordinatorCode:gateway[2].error.data,workspaceCode:denial.code,
    scope:"ordinary local tools/call on two existing endpoints",modelSessions:0,workerObserved:null,
    formalReadCasePassed:false,stagedChanges:0,auditId:denial.auditId,dir};
}
function run() {
  const runId=randomUUID(),taskId="host-unknown-mcp",marker="SYNTHETIC_"+randomUUID();
  const grant={runId,taskId,files:[{path:"inside.txt",text:marker}],readFiles:["inside.txt"],writeFiles:[],allowedOperations:tools,accept:()=>false};
  const candidate=prepareCandidate(grant,{runId,taskId},"Synthetic Host dispatcher regression.",Date.now()+90000);
  verifyPrepared(candidate);
  const dir=fs.mkdtempSync(path.join(reportRoot,"unknown-mcp-"));
  const coordinator=invoke(process.execPath,[path.join(root,"scripts/oma-mcp-stdio.js")],dir,"coordinator");
  const broker=invoke(candidate.server.command,candidate.server.args,dir,"broker");
  save(path.join(dir,"host-control.json"),{runId,candidate:candidate.dir,coordinator,broker,inputSha256:sha(marker)});
  const result=inspect(dir);save(path.join(dir,"readback.json"),result);
  return result;
}
if(require.main===module){
  try {const result=process.argv.length===2?run():inspect(path.resolve(process.argv[2]));console.log(JSON.stringify(result));}
  catch(error){console.error(error.message);process.exitCode=1;}
}
module.exports={run,inspect};
