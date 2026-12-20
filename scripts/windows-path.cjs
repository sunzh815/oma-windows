'use strict';
if (process.platform === 'win32') {
  const path = require('node:path');
  const dirs = [path.dirname(process.execPath)];
  if (process.env.APPDATA && process.arch === 'x64') {
    dirs.push(path.join(process.env.APPDATA, 'npm/node_modules/@openai/codex/node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/bin'));
  }
  const search = [...dirs.filter(d => require('node:fs').existsSync(d)), process.env.PATH].join(';');
  delete process.env.Path;
  process.env.PATH = search;
}
