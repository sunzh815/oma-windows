"use strict";

const path=require("node:path");
const {randomUUID}=require("node:crypto");
const {parseArgs}=require("node:util");
const {createApplication}=require("./oma-mcp-stdio");
const {normalizeWorkerContract}=require("../src/execution/workspace-contract");
const {normalizeAnalysisContract}=require("../src/execution/analysis-contract");
const {normalizeSessionContract}=require("../src/execution/session-contract");

const root=path.resolve(__dirname,"..");
const projects=path.join(root,"work/agent-workspaces/antigravity");
const help=[
  "在 OMA 中给 AGY 派任务，所有任务均进入正常 RunStore。",
  '编辑  node scripts/oma-agy-work.js edit --workspace 项目子目录 --file shipping.js --goal "修复免运费门槛的边界条件"',
  '分析  node scripts/oma-agy-work.js analyze --workspace 项目子目录 --file shipping.js --goal "解释计价条件并给出原文位置"',
  '续问  node scripts/oma-agy-work.js session --goal "记住本次任务代号 ALPHA" --follow-up "返回代号"',
  '测试  node scripts/oma-agy-work.js test --suite cartons',
  '项目操作  node scripts/oma-agy-work.js ops --project cartons --goal "检查装箱代码的语法并运行完整回归"',
  '可选 --only command 或 --only test_execution，只派一种操作。',
  "--file 可重复。edit 只准修改点名文件，analyze 支持最多三个 JS 文件，session 支持一至三次续问。",
  "编辑时相对文件名使用 ASCII，文件内容支持中文。",
  "工作区根目录 "+projects
].join("\n");

function planFor(mode,args) {
  if(typeof args.goal!=="string" || !args.goal.trim())throw Error("请提供 --goal。");
  const task={taskId:mode,preferredAgent:"antigravity",role:"owner",goal:args.goal,dependsOn:[]};
  if(mode==="session") {
    if(args.workspace || args.file?.length)throw Error("文本会话只接受 --goal 和 --follow-up。");
    task.requires=["persistent_session"];
    task.sessionContract=normalizeSessionContract({followUps:args["follow-up"]});
  } else {
    if(!["edit","analyze"].includes(mode) || !args.workspace || !args.file?.length || args["follow-up"]?.length)throw Error(help);
    const absolute=path.resolve(projects,args.workspace),rel=path.relative(projects,absolute);
    if(!rel || rel===".." || rel.startsWith(".."+path.sep) || path.isAbsolute(rel))throw Error("请选择 AGY 工作区下的项目子目录。");
    const workspace=path.relative(root,absolute).split(path.sep).join("/");
    if(mode==="analyze") {
      task.requires=["repo_analysis","filesystem_read","structured_response"];
      task.analysisContract=normalizeAnalysisContract({workspace,sourceFiles:args.file});
    } else {
      task.requires=["filesystem_read","filesystem_write","coding"];
      task.executionProfile="coding_safe";
      task.workerContract=normalizeWorkerContract({workspace,taskType:"code",outputs:args.file,allowedChanges:args.file,
        acceptance:args.file.map(file=>({path:file,kind:"non_empty"}))});
    }
  }
  return {planId:"agy-"+mode+"-"+randomUUID(),goal:args.goal,tasks:[task]};
}
async function main(argv) {
  if(!argv.length || argv.includes("--help"))return console.log(help);
  if(argv[0]==="ops") {
    const {values}=parseArgs({args:argv.slice(1),options:{project:{type:"string"},goal:{type:"string"},only:{type:"string"}}});
    const operations=values.only === undefined ? ["command","test_execution"] : [values.only];
    const app=createApplication();
    const result=await app.callTool("oma_run_plan",{plan:{projectOperations:{project:values.project,goal:values.goal,operations}}});
    console.log(JSON.stringify({runId:result.runId,status:result.status,projectOperations:result.projectOperations,
      ...(result.validation && {validation:result.validation})},null,2));
    if(result.status!=="SUCCEEDED")process.exitCode=1;
    return;
  }
  if(argv[0]==="test") {
    const {values}=parseArgs({args:argv.slice(1),options:{suite:{type:"string"}}});
    const app=createApplication();
    const result=await app.callTool("oma_run_plan",{plan:{projectTest:values.suite}});
    console.log(JSON.stringify(result,null,2));
    if(result.status!=="SUCCEEDED")process.exitCode=1;
    return;
  }
  const {values}=parseArgs({args:argv.slice(1),options:{workspace:{type:"string"},file:{type:"string",multiple:true},
    goal:{type:"string"},"follow-up":{type:"string",multiple:true}}});
  const plan=planFor(argv[0],values), task=plan.tasks[0];
  const app=createApplication();
  const inventory=await app.callTool("oma_get_capabilities");
  const agy=inventory.agents.find(a=>a.agentId==="antigravity");
  const missing=task.requires.filter(cap=>!agy?.dispatchableCapabilities.includes(cap));
  if(missing.length)throw Error("AGY 当前不可派发 "+missing.join(", "));
  const gate=await app.callTool("oma_validate_plan",{plan});
  if(!gate.valid)throw Error(JSON.stringify(gate.errors));
  const run=await app.callTool("oma_run_plan",{plan,waitForCompletion:true});
  if(!run.runId)throw Error(JSON.stringify(run.errors??run.status));
  const result=await app.callTool("oma_get_task_result",{runId:run.runId,taskId:task.taskId});
  console.log(JSON.stringify({runId:run.runId,status:run.status,owner:result?.owner,transport:result?.transport,
    answer:result?.output,artifacts:result?.artifacts,error:result?.error},null,2));
  if(run.status!=="SUCCEEDED")process.exitCode=1;
}
if(require.main===module) {
  process.env.OMA_EXECUTION_TIMEOUT_MS ||= "90000";
  main(process.argv.slice(2)).catch(e=>{console.error(e.message);process.exitCode=1;});
}
module.exports={planFor};
