"use strict";
const fs = require("node:fs"), path = require("node:path");
const { relativePath } = require("../src/agents/integrations/antigravity/scoped-file-broker");
const root = path.resolve(__dirname, "..");
const workspaceRoot = path.join(root, "work/agent-workspaces/antigravity");
const profile = "scoped_workspace_read";
const help = [
  "在 OMA 中派 Antigravity 读取指定文件并回答问题",
  "",
  'node scripts/oma-agy-read.js --workspace "项目子目录" --file "docs/readme.md" --question "这份说明有哪些前置条件？"',
  "",
  "可重复使用 --file 指定多个 UTF-8 文件（最多 128 个）。相对文件名使用 ASCII，内容可为中文。",
  "工作区可使用绝对路径，或相对于以下目录的子目录",
  workspaceRoot,
  "--check  核对工作区、文件清单和当前 ACP 路由，不创建授权或运行任务。",
  "--json   输出结构化结果，适合其他程序读取。",
  "--help   显示帮助。"
].join("\n");

function parseArgs(argv) {
  if (argv.length===1 && ["--help","-h"].includes(argv[0])) return {help:true};
  const args={files:[],check:false,json:false};
  for (let i=0;i<argv.length;i++) {
    const name=argv[i];
    if (name==="--check" || name==="--json") {args[name.slice(2)]=true;continue;}
    if (!["--workspace","--file","--question"].includes(name)) throw Error("未知参数 "+name+"。使用 --help 查看示例。");
    const value=argv[++i];
    if (!value || !value.trim() || value.startsWith("--")) throw Error(name+" 缺少参数值。");
    if (name==="--file") {
      let file;
      try {file=relativePath(value);} catch {throw Error("文件路径须位于工作区内，且不能是受保护路径。");}
      if (!/^[\x20-\x7e]+$/.test(file)) throw Error("当前 ACP 只读工具要求相对文件名使用 ASCII。");
      args.files.push(file);
    } else {
      const key=name.slice(2);
      if (args[key]!==undefined) throw Error(name+" 只能指定一次。");
      args[key]=value;
    }
  }
  if (!args.workspace || !args.question || !args.files.length) throw Error("请提供 --workspace、至少一个 --file 和 --question。");
  if (args.files.length>128 || new Set(args.files.map(f=>f.toLowerCase())).size!==args.files.length)
    throw Error("清单最多 128 个文件，且文件名不能重复。");
  if (Buffer.byteLength(args.question)>32768) throw Error("问题超过 32768 字节。");
  args.workspace=path.resolve(workspaceRoot,args.workspace);
  const rel=path.relative(workspaceRoot,args.workspace);
  if (!rel || rel===".." || rel.startsWith(".."+path.sep) || path.isAbsolute(rel))
    throw Error("请选择 AGY 已授权工作区下的一个子目录："+workspaceRoot);
  return args;
}

function checkListedFiles(args) {
  // Inspect only the named entries, checking each component before descending.
  // File contents and final handle verification belong to the runtime broker.
  const checked = new Set();
  function checkEntry(file, directory) {
    if (directory && checked.has(file)) return;
    const parent=path.dirname(file);
    if (parent!==file) checkEntry(parent,true);
    const stat=fs.lstatSync(file);
    if (stat.isSymbolicLink() || (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink!==1))
      throw Error("清单包含重定向、硬链接或无效的文件类型："+file);
    if (directory) checked.add(file);
  }
  for (const file of args.files) checkEntry(path.join(args.workspace,file),false);
}

async function execute(argv, host={}) {
  const args=parseArgs(argv);
  if (args.help) return {help};
  checkListedFiles(args);
  const server = (host.createApplication ?? require("./oma-mcp-stdio").createApplication)();
  const capabilities=await server.callTool("oma_get_capabilities");
  const agent=capabilities.agents?.find(a=>a.agentId==="antigravity");
  if (!agent?.transportHealth?.acp?.available || !agent.dispatchableCapabilities?.includes("filesystem_read") ||
    !agent.availableProfiles?.includes(profile)) throw Error("当前 OMA 未开放 AGY 的 ACP 文件读取。请核对该路由的运行状态和授权记录。");
  if (args.check) return {check:true,workspace:args.workspace,files:args.files,profile};
  const issue=host.issueReadTask ?? require("../src/agents/integrations/antigravity/acp-read-host-grant").issueReadTask;
  const taskId="read";
  const plan=issue({workspace:args.workspace,readFiles:args.files,taskId,goal:args.question});
  const validation=await server.callTool("oma_validate_plan",{plan});
  if (!validation.valid || validation.resolvedAssignments?.[0]?.resolvedOwner!=="antigravity")
    throw Error("OMA 未将只读任务分配给 AGY。"+JSON.stringify(validation.errors??[]));
  const run=await server.callTool("oma_run_plan",{plan,waitForCompletion:true});
  if (!run.runId) throw Error("OMA 未创建运行。"+JSON.stringify(run.errors??run.error??run.status));
  const result=await server.callTool("oma_get_task_result",{runId:run.runId,taskId});
  const storeDir=path.resolve(process.env.OMA_RUN_STORE_DIR || path.join(root,"work/run-store"));
  const store=host.store ?? new (require("../src/plan/file-run-store").FileRunStore)({dir:storeDir});
  const record=store.getRun(run.runId);
  const meta=record?.executionResult?.tasks?.find(row=>row.taskId===taskId)?.metadata;
  const out={status:run.status,runId:run.runId,taskId,record:path.join(storeDir,run.runId+".json")};
  if (run.status!=="SUCCEEDED" || result?.status!=="SUCCESS")
    return {...out,status:"FAILED",error:result?.error?.reason || result?.error?.code || run.status,evidence:meta?.evidence??null};
  const receipt=meta?.readProduction;
  if (result.owner!=="antigravity" || result.transport!=="acp" || receipt?.runId!==run.runId || receipt.taskId!==taskId ||
    !receipt.evidence || !receipt.operations?.length || !meta.cleanupComplete)
    return {...out,status:"FAILED",error:"ACP_READ_RECEIPT_MISSING"};
  return {...out,answer:result.output,evidence:receipt.evidence,operations:receipt.operations};
}

if (require.main===module) {
  const argv=process.argv.slice(2),json=argv.includes("--json");
  execute(argv).then(out=>{
    if (out.help) console.log(out.help);
    else if (json) console.log(JSON.stringify(out,null,2));
    else if (out.check) console.log("派单前检查通过。\n工作区 "+out.workspace+"\n文件 "+out.files.join(", "));
    else {
      console.log(out.status==="SUCCEEDED" ? out.answer : "任务失败 "+out.error);
      console.log("\nrunId "+out.runId+"\n运行记录 "+out.record+(out.evidence?"\n工具证据 "+out.evidence:""));
    }
    if (out.status==="FAILED") process.exitCode=1;
  }).catch(error=>{
    const message=error.code==="ENOENT" ? "指定的工作区或文件不存在。"+(error.path??"") : error.message;
    console.error(json?JSON.stringify({status:"ERROR",error:message}):message);
    process.exitCode=1;
  });
}
module.exports={parseArgs,execute};
