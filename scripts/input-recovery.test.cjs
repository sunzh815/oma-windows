'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const cases=JSON.parse("[{\"path\":\"src/execution/execution-timeout.js\",\"export\":\"resolveExecutionTimeoutMs\",\"args\":[{\"OMA_EXECUTION_TIMEOUT_MS\":\"  \\t \"}],\"expected\":90000},{\"path\":\"src/execution/execution-timeout.js\",\"export\":\"resolveExecutionTimeoutMs\",\"args\":[{\"OMA_EXECUTION_TIMEOUT_MS\":\"30000\"}],\"expected\":30000},{\"path\":\"src/execution/execution-timeout.js\",\"export\":\"resolveExecutionTimeoutMs\",\"args\":[{\"OMA_EXECUTION_TIMEOUT_MS\":\"99\"}],\"throws\":\"RangeError\"},{\"path\":\"src/execution/execution-timeout.js\",\"export\":\"resolveExecutionTimeoutMs\",\"args\":[{\"OMA_EXECUTION_TIMEOUT_MS\":\"12s\"}],\"throws\":\"TypeError\"},{\"path\":\"src/execution/execution-timeout.js\",\"export\":\"resolveExecutionTimeoutMs\",\"args\":[{\"OMA_EXECUTION_TIMEOUT_MS\":\"300001\"}],\"throws\":\"RangeError\"},{\"path\":\"src/execution/execution-timeout.js\",\"export\":\"resolveExecutionTimeoutMs\",\"args\":[{\"OMA_EXECUTION_TIMEOUT_MS\":\"1500.5\"}],\"throws\":\"TypeError\"},{\"path\":\"src/agents/integrations/antigravity/progress-deadline.js\",\"export\":\"isProgress\",\"args\":[{\"sessionUpdate\":\"agent_message_chunk\",\"content\":{\"type\":\"text\",\"text\":\" ​ \"}}],\"expected\":false},{\"path\":\"src/agents/integrations/antigravity/progress-deadline.js\",\"export\":\"isProgress\",\"args\":[{\"sessionUpdate\":\"agent_thought_chunk\",\"content\":{\"type\":\"text\",\"text\":\"a​ \"}}],\"expected\":true},{\"path\":\"src/agents/integrations/antigravity/progress-deadline.js\",\"export\":\"isProgress\",\"args\":[{\"sessionUpdate\":\"tool_call\",\"content\":{\"type\":\"text\",\"text\":\"abc\"}}],\"expected\":false},{\"path\":\"src/agents/integrations/antigravity/progress-deadline.js\",\"export\":\"isProgress\",\"args\":[{\"sessionUpdate\":\"agent_thought_chunk\",\"content\":{\"type\":\"text\",\"text\":\"​\\t\\n​\\r ​\"}}],\"expected\":false},{\"path\":\"src/agents/integrations/antigravity/progress-deadline.js\",\"export\":\"isProgress\",\"args\":[{\"sessionUpdate\":\"agent_message_chunk\",\"content\":{\"type\":\"text\",\"text\":\" ​‌​ \"}}],\"expected\":true},{\"path\":\"src/agents/integrations/antigravity/progress-deadline.js\",\"export\":\"limits\",\"args\":[90000,false],\"expected\":{\"initialMs\":90000,\"idleMs\":45000,\"hardMs\":300000}},{\"path\":\"src/execution/execution-timeout.js\",\"export\":\"resolveExecutionTimeoutMs\",\"args\":[{}],\"expected\":90000}]");
for(const [i,c] of cases.entries())test(c.path+' #'+i,()=>{
  const m=require('../'+c.path),fn=c.export?m[c.export]:m;
  assert.equal(typeof fn,'function');
  if(c.throws)assert.throws(()=>fn(...c.args),{name:c.throws});
  else assert.deepEqual(fn(...c.args),c.expected);
});
test('blank overrides keep the 90 second initial and 5 minute progress windows',t=>{
  const k='OMA_EXECUTION_TIMEOUT_MS',old=process.env[k];
  t.after(()=>{if(old===undefined)delete process.env[k];else process.env[k]=old;});
  const {limits}=require('../src/agents/integrations/antigravity/progress-deadline');
  const {resolveExecutionTimeoutMs}=require('../src/execution/execution-timeout');
  process.env[k]='  ';
  assert.deepEqual(limits(resolveExecutionTimeoutMs()),{initialMs:90000,idleMs:45000,hardMs:300000});
  process.env[k]='90000';
  assert.equal(limits(resolveExecutionTimeoutMs()).hardMs,90000);
});
