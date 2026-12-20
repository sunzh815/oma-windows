"use strict";

const { runAgyText } = require('./client');
const { redactDiagnosticText } = require('../../src/agents/integrations/antigravity/runtime-signals');
async function main(argv = process.argv.slice(2)) {
  let prompt, format = 'text';
  for (let i = 0; i < argv.length; i++) {
    if (['--print', '-p'].includes(argv[i])) { if (prompt !== undefined || !argv[i + 1]) throw Error('Provide one --print prompt.'); prompt = argv[++i]; }
    else if (argv[i] === '--output-format') { format = argv[++i]; if (!['text', 'json'].includes(format)) throw Error('Output format must be text or json.'); }
    else if (['--help', '-h'].includes(argv[i])) { console.log('AGY ACP text client (no files or tools; not an OMA capability approval)\nUsage: node tools/antigravity-acp-text/cli.js --print "Your prompt" [--output-format json]'); return; }
    else throw Error(`Unsupported argument: ${argv[i]}`);
  }
  if (!prompt?.trim()) throw Error('Use --print "Your prompt". This entry accepts text only.');
  const controller = new AbortController();
  const cancel = () => controller.abort(); process.once('SIGINT', cancel);
  try {
    const result = await runAgyText({ prompt, signal: controller.signal });
    if (format === 'json') console.log(JSON.stringify(result, null, 2));
    else if (result.status === 'SUCCESS') console.log(result.response);
    else console.error(`${result.error?.code || result.status}: ${result.error?.message || 'No valid result'}\nEvidence: ${result.metadata.evidence}`);
    process.exitCode = result.status === 'SUCCESS' ? 0 : result.status === 'CANCELLED' ? 130 : 1;
  } finally { process.removeListener('SIGINT', cancel); }
}
if (require.main === module) main().catch(error => { console.error(redactDiagnosticText(error.message)); process.exitCode = 1; });
module.exports = { main };
