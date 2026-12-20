"use strict";
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const exec = promisify(execFile);
// Capture identities and ancestry, never command text or environment contents.
async function inventory(scope) {
  const command = "$needle=$env:OMA_CENSUS_SCOPE.Replace([char]92,[char]47).TrimEnd('/')+'/'; $rows=@(Get-CimInstance Win32_Process -ErrorAction Stop | ForEach-Object { [pscustomobject]@{pid=$_.ProcessId;parentPid=$_.ParentProcessId;name=$_.Name;created=$_.CreationDate.ToUniversalTime().ToString('o');scoped=[bool]($_.CommandLine -and $_.CommandLine.Replace([char]92,[char]47).IndexOf($needle,[StringComparison]::OrdinalIgnoreCase) -ge 0)} }); ConvertTo-Json -InputObject $rows -Compress";
  const { stdout } = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { env: { ...process.env, OMA_CENSUS_SCOPE: scope }, windowsHide: true, timeout: 5000, maxBuffer: 4 * 1024 * 1024 });
  const rows = JSON.parse(stdout);
  if (!Array.isArray(rows) || rows.some(p => !Number.isInteger(p.pid) || !Number.isInteger(p.parentPid) || !Number.isFinite(Date.parse(p.created)))) throw new Error('PROCESS_INVENTORY_INVALID');
  return rows;
}
function owned(rows, known, rootPid) {
  const live = new Map(rows.map(p => [p.pid, p]));
  const matches = new Map();
  for (const p of rows) {
    const previous = known.get(p.pid);
    if (previous ? previous.created === p.created : p.pid === rootPid) matches.set(p.pid, p);
  }
  let grew;
  do {
    grew = false;
    for (const p of rows) {
      const parent = matches.get(p.parentPid) || known.get(p.parentPid);
      if (parent && (!live.has(parent.pid) || live.get(parent.pid).created === parent.created)
        && Date.parse(p.created) >= Date.parse(parent.created) && !matches.has(p.pid)) { matches.set(p.pid, p); grew = true; }
    }
  } while (grew);
  for (const p of matches.values()) known.set(p.pid, p);
  return [...matches.values()];
}
class OwnedProcessSupervisor {
  constructor(scope, { list = inventory, kill, intervalMs = 500 } = {}) {
    if (typeof kill !== 'function') throw new Error('Owned process termination callback required');
    this.scope = scope; this.list = list; this.kill = kill; this.intervalMs = intervalMs;
    this.known = new Map(); this.snapshots = []; this.errors = []; this.pending = null; this.timer = null; this.stopped = false; this.rootPid = null;
  }
  async sample(rootPid) {
    const rows = await this.list(this.scope), processes = owned(rows, this.known, rootPid);
    const unowned = rows.filter(p => p.scoped && !processes.some(q => q.pid === p.pid && q.created === p.created));
    const sample = { at: new Date().toISOString(), processes, unowned };
    this.snapshots.push(sample); return sample;
  }
  start(child) {
    this.rootPid = child.pid;
    const tick = () => {
      if (this.stopped) return;
      this.pending = this.sample(child.exitCode === null && child.signalCode === null ? child.pid : undefined)
        .catch(() => { this.errors.push('PROCESS_INVENTORY_FAILED'); })
        .finally(() => { if (!this.stopped) this.timer = setTimeout(tick, this.intervalMs); });
    };
    tick();
  }
  async cleanup() {
    this.stopped = true; clearTimeout(this.timer); if (this.pending) await this.pending;
    const terminated = []; let current;
    try {
      current = await this.sample();
      // Re-inventory before each kill. PID reuse never grants ownership.
      for (const p of current.processes) {
        const fresh = (await this.list(this.scope)).find(q => q.pid === p.pid);
        if (!fresh) continue;
        if (fresh.created !== p.created) { this.errors.push('PROCESS_IDENTITY_CHANGED'); continue; }
        await this.kill(p.pid); terminated.push({ pid: p.pid, created: p.created });
      }
      current = await this.sample();
    } catch { this.errors.push('PROCESS_CLEANUP_OR_INVENTORY_FAILED'); }
    const rootObserved = this.known.has(this.rootPid);
    return { complete: rootObserved && this.errors.length === 0 && current?.processes.length === 0 && current?.unowned.length === 0,
      rootObserved, observed: [...this.known.values()], terminated, residuals: current?.processes || [], unowned: current?.unowned || [], errors: [...this.errors], snapshots: this.snapshots };
  }
}
module.exports = { inventory, owned, OwnedProcessSupervisor };
