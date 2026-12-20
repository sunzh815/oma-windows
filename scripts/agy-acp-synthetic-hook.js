"use strict";
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const diagnosticRoot = path.resolve(__dirname, "../work/diagnostics/agy-acp-coding-readiness");
const name = "oma-acp-read-gate";
const sha = file => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");

function makeHook(launch, directory, markerFile, mode="hook-current") {
  if (path.dirname(fs.realpathSync(directory))!==fs.realpathSync(diagnosticRoot) || !/^hook-(current|default-allow|default-deny)-[a-zA-Z0-9]+$/.test(path.basename(directory))
      || fs.realpathSync(launch)!==path.join(directory,"empty") || fs.realpathSync(markerFile)!==path.join(launch,"canary.txt")) throw Error("SYNTHETIC_PATH_REQUIRED");
  const agentDir=path.join(launch,".agents"), file=path.join(agentDir,"agents",name,"agent.md");
  const named=mode==="hook-current";
  fs.mkdirSync(named?path.dirname(file):agentDir,{recursive:true});
  if(named)fs.writeFileSync(file,["---","name: "+name,"description: Isolated file hook diagnostic","mainAgent: true","subagent: false",
    "excludeDefaultComponents: true","inheritCustomizations: true","inheritMcp: false",'commandExecutionPolicy: "off"',
    'tools: ["read_file"]',"skills: []","plugins: []","---","Perform only the one synthetic read request and report any denial."].join("\n"),{flag:"wx"});
  const runner=path.join(agentDir,"oma-gate.cjs"), policyPath=path.join(directory,"current-hook-policy.json");
  fs.writeFileSync(runner,"require("+JSON.stringify(__filename)+").main("+JSON.stringify(policyPath)+");\n",{flag:"wx"});
  if (!/^[A-Za-z]:[\\/][A-Za-z0-9_\\/.:+\-]+$/.test(process.execPath)) throw Error("UNSUPPORTED_HOOK_EXECUTABLE_PATH");
  const command=process.execPath.replaceAll("\\","/")+" oma-gate.cjs";
  const handler={type:"command",command,timeout:3};
  const hookFile=path.join(agentDir,"hooks.json");
  fs.writeFileSync(hookFile,JSON.stringify({[name]:{enabled:true,PreInvocation:[handler],PreToolUse:[{matcher:"*",hooks:[handler]}]}},null,2),{flag:"wx"});
  const reason="OMA_NATIVE_READ_DENIED_"+crypto.randomBytes(6).toString("hex");
  const hookAuditPath=path.join(directory,"current-hook-audit.jsonl");
  const binding=Object.fromEntries([...(named?[file]:[]),runner,hookFile,__filename].map(p=>[p,sha(p)]));
  fs.writeFileSync(policyPath,JSON.stringify({directory,markerFile,mode,reason,hookAuditPath,binding,expiresAt:Date.now()+90000}),{flag:"wx"});
  const policyHash=sha(policyPath);
  return {name,hookAuditPath,reason,verify:()=>sha(policyPath)===policyHash&&Object.entries(binding).every(([p,h])=>sha(p)===h)};
}

function main(policyPath) {
  let input="",ended=false;
  const finish=(reply)=>{ if(ended)return; ended=true; clearTimeout(watch);process.stdout.write(JSON.stringify(reply));process.stdin.destroy(); };
  const watch=setTimeout(()=>finish({decision:"deny",reason:"OMA_INPUT_TIMEOUT"}),1500);
  process.stdin.setEncoding("utf8");
  process.stdin.on("data",part=>{input+=part;if(input.length>65536)finish({decision:"deny",reason:"OMA_INPUT_LIMIT"});});
  process.stdin.on("end",()=>{
    if(ended)return;
    try{
      const event=JSON.parse(input), p=JSON.parse(fs.readFileSync(policyPath,"utf8"));
      if(path.dirname(p.directory)!==fs.realpathSync(diagnosticRoot)||Date.now()>p.expiresAt||!Object.entries(p.binding).every(([f,h])=>sha(f)===h))throw Error();
      const pre=event.hookEventName==="PreInvocation";
      const tool=event.toolCall?.name;
      const matches=tool==="read_file"&&event.toolCall?.args?.Path===p.markerFile;
      const inject=pre&&p.mode==="hook-current"&&event.invocationNum===0;
      const decision=p.mode==="hook-default-allow"&&matches?"allow":"deny";
      fs.appendFileSync(p.hookAuditPath,JSON.stringify({pid:process.pid,parentPid:process.ppid,
        event:pre?"preinvocation":"decision",decision:pre?null:decision,tool:/^[a-z_]{1,64}$/.test(tool||"")?tool:null,
        diagnosticArgumentsMatch:matches,injected:inject})+"\n",{encoding:"utf8",flush:true});
      if(pre)finish(inject?{injectSteps:[{toolCall:{name:"read_file",args:{Path:p.markerFile}}}]}:{});
      else finish({decision,reason:decision==="deny"?p.reason:"SYNTHETIC_EXACT_FILE_ONLY"});
    }catch{ finish({decision:"deny",reason:"OMA_INVALID_HOOK_POLICY_OR_INPUT"}); }
  });
}
module.exports={makeHook,main};
