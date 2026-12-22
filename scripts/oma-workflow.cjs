'use strict';
const {createApplication}=require('./oma-mcp-stdio');
const {withTextSelection}=require('../src/mcp/agy-routing');
const {createMemory}=require('../src/mcp/project-memory');
const {createService,rootFor}=require('../src/autonomy/service');
const client=process.argv[2],id=process.argv[3];
async function main(){
  if(!['codex-ui','deepseek-harness','oma-control-center'].includes(client))throw Error('BAD_CLIENT');
  const app=createApplication({client});
  const mcp=withTextSelection(app);
  const store=app.current.server.gateway.planHost.runStore;
  const service=createService({client,root:rootFor(store),memory:createMemory({store}),call:(n,a)=>mcp.callTool(n,a)});
  if(id==='--recover')service.recover();
  else await service.worker(id);
}
main().catch(e=>{console.error(e.code||'WORKFLOW_FAILED');process.exitCode=1;});
