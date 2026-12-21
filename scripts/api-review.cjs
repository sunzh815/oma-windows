'use strict';
const {createApplication} = require('./oma-mcp-stdio');
const plan = require('../examples/api-review.json');

async function main() {
  const {withTextSelection} = require('../src/mcp/agy-routing');
  const app = withTextSelection(createApplication());
  const check = await app.callTool('oma_validate_plan',{plan});
  if (!check.valid) throw new Error(JSON.stringify(check.errors));
  const assignments = check.resolvedAssignments.map(a => [a.taskId,a.resolvedAgent]);
  if (JSON.stringify(assignments) !== JSON.stringify(plan.tasks.map(t => [t.taskId,t.preferredAgent]))) {
    throw new Error('The three requested workers are not all available.');
  }
  console.table(check.resolvedAssignments.map(({taskId,resolvedAgent,agy,codex}) => ({
    task:taskId, worker:resolvedAgent, model:(agy||codex)?.model, effort:(agy||codex)?.thoughtLevel
  })));
  if (!process.argv.includes('--run')) return;
  const run = await app.callTool('oma_run_plan',{plan,waitForCompletion:true});
  console.log('Run',run.runId,run.status);
  for (const {taskId} of plan.tasks) {
    const task = await app.callTool('oma_get_task_result',{runId:run.runId,taskId});
    console.log(taskId,task?.status,task?.output || task?.error?.code || '');
    if (task?.status !== 'SUCCESS') process.exitCode = 1;
  }
}
main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
