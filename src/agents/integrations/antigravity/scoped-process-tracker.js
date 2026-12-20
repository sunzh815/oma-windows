"use strict";
const { execFile } = require("node:child_process"), { promisify } = require("node:util");
const exec = promisify(execFile);
const { defaultInspectProcess, defaultForceKillTree } = require("./runtime-job-manager.js");
function sameProcess(left, right) {
  return Boolean(left && right && left.pid === right.pid && left.parentPid === right.parentPid
    && left.creationDate === right.creationDate);
}
async function census(scope) {
  // Only metadata leaves PowerShell; command lines are used locally to recover scoped orphans.
  const command = "$needle=$env:OMA_PROCESS_SCOPE.Replace([char]92,[char]47).TrimEnd('/')+'/'; $p = @(Get-CimInstance Win32_Process -ErrorAction Stop | ForEach-Object { [pscustomobject]@{ pid=$_.ProcessId; parentPid=$_.ParentProcessId; name=$_.Name; creationDate=$_.CreationDate.ToUniversalTime().ToString('o'); scoped=([bool]($_.CommandLine -and $_.CommandLine.Replace([char]92,[char]47).IndexOf($needle, [StringComparison]::OrdinalIgnoreCase) -ge 0)) } }); ConvertTo-Json -InputObject $p -Compress";
  const { stdout } = await exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], { env: { ...process.env, OMA_PROCESS_SCOPE: scope }, windowsHide: true, timeout: 5000, maxBuffer: 4 * 1048576 });
  const rows = JSON.parse(stdout);
  if (!Array.isArray(rows) || rows.some(p => !Number.isInteger(p.pid) || !Number.isInteger(p.parentPid) || !Number.isFinite(Date.parse(p.creationDate)))) throw new Error("SCOPED_PROCESS_CENSUS_INVALID");
  return rows;
}
class ScopedProcessTracker {
  constructor(scope, { inventory = census, inspect = defaultInspectProcess, kill = defaultForceKillTree } = {}) {
    this.scope = scope; this.inventory = inventory; this.inspect = inspect; this.kill = kill;
    this.known = new Map(); this.snapshots = []; this.errors = []; this.unownedScoped = []; this.stopped = false; this.timer = null; this.pending = null;
  }
  recordInspectedRoot(identity) {
    if (!identity || identity.pid !== this.rootPid || !this.matchesRoot?.(identity)) return false;
    const existing = this.known.get(identity.pid);
    if (existing && !sameProcess(existing, identity)) {
      this.errors.push("PROCESS_IDENTITY_CHANGED"); return false;
    }
    // The targeted OS query can observe a short-lived child that exits before the full census.
    this.inspectedRoot = { pid: identity.pid, parentPid: identity.parentPid, creationDate: identity.creationDate };
    if (!existing) this.known.set(identity.pid, this.inspectedRoot);
    return true;
  }
  capture(rows, rootPid) {
    const matches = new Map();
    for (const p of rows) {
      const known = this.known.get(p.pid);
      if (sameProcess(known, p) || (!known && p.pid === rootPid && (!this.matchesRoot || this.matchesRoot(p)))) matches.set(p.pid, p);
    }
    let changed;
    do {
      changed = false;
      for (const p of rows) {
        if (p.pid === this.rootPid) continue;
        const parent = matches.get(p.parentPid) || this.known.get(p.parentPid);
        // A recycled parent's PID must never confer ownership on an unrelated process.
        const liveParent = rows.find(item => item.pid === p.parentPid);
        if (parent && (!liveParent || sameProcess(liveParent, parent))
          && Date.parse(p.creationDate) >= Date.parse(parent.creationDate) && !matches.has(p.pid)) {
          matches.set(p.pid, p); changed = true;
        }
      }
    } while (changed);
    for (const p of matches.values()) this.known.set(p.pid, p);
    // A path mention alone never proves ownership (e.g. the user's editor).
    // Unknown scoped processes block cleanup verification, but are never killed.
    this.unownedScoped = rows.filter(p => p.scoped && !matches.has(p.pid));
    const result = [...matches.values()]; this.snapshots.push({ at: new Date().toISOString(), processes: result, unownedScoped: this.unownedScoped }); return result;
  }
  async sample(rootPid) { return this.capture(await this.inventory(this.scope), rootPid); }
  start(rootPid, isAlive = () => true, matchesRoot) {
    this.rootPid = rootPid; this.matchesRoot = matchesRoot;
    const tick = () => {
      if (this.stopped) return;
      this.pending = this.inventory(this.scope).then(rows => this.capture(rows, isAlive() ? rootPid : undefined)).catch(e => this.errors.push(e.code || "PROCESS_CENSUS_FAILED")).finally(() => {
        if (!this.stopped) this.timer = setTimeout(tick, 500);
      });
    };
    tick();
  }
  async finish() {
    this.stopped = true; clearTimeout(this.timer); if (this.pending) await this.pending;
    const survivors = await this.sample(); const terminated = [];
    for (const p of survivors) {
      const current = await this.inspect(p.pid);
      if (!current) continue;
      if (!sameProcess(current, p)) { this.errors.push("PROCESS_IDENTITY_CHANGED"); continue; }
      await this.kill(p.pid); terminated.push({ pid: p.pid, creationDate: p.creationDate });
    }
    const residuals = await this.sample();
    return { snapshots: this.snapshots, inspectedRoot: this.inspectedRoot, observed: [...this.known.values()], terminated, residuals, unownedScoped: this.unownedScoped, errors: this.errors, complete: residuals.length === 0 && this.unownedScoped.length === 0 && this.errors.length === 0 };
  }
}
module.exports = { census, ScopedProcessTracker, sameProcess };
