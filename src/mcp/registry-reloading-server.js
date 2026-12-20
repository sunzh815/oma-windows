"use strict";
const fs = require('node:fs');
const { createHash } = require('node:crypto');
const { validateRegistry } = require('../agents/registry/capability-registry');
const { operationalRevision } = require('../agents/registry/operational-release-revision');
const ADMISSION = new Set(['oma_get_capabilities', 'oma_validate_plan', 'oma_run_plan']);
function failure(code) { return Object.assign(new Error(code), { code }); }

// Replace an idle admission snapshot, never mutate an in-flight Gateway or Gate.
// RuntimeRegistry and RunStore are owned by the caller and survive every refresh.
class RegistryReloadingServer {
  constructor({ registryPath, createServer, read = fs.readFileSync }) {
    this.registryPath = registryPath; this.createServer = createServer; this.read = read;
    this.current = null; this.inFlight = 0; this.generation = 0;
    this.refresh();
  }
  refresh() {
    let bytes;
    try { bytes = this.read(this.registryPath); }
    catch { throw failure('REGISTRY_READ_FAILED'); }
    const fingerprint = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
    const revision = operationalRevision(this.registryPath);
    if (this.current?.fingerprint === fingerprint && this.current.revision === revision) return;
    // Includes the async preflight gap and waitForCompletion=false background runs.
    if (this.inFlight || this.current?.isBusy()) throw failure('REGISTRY_REFRESH_PENDING');
    let replacement;
    try {
      const registry = validateRegistry(JSON.parse(bytes.toString('utf8')));
      replacement = this.createServer(registry);
      if (registry.agents.codex?.capabilities.persistent_session?.sessionGrant)
        require('../execution/host-codex-session').installCodexSessionHost(replacement.server.gateway, registry);
    }
    catch { throw failure('REGISTRY_RELOAD_FAILED'); }
    if (!replacement?.server || typeof replacement.isBusy !== 'function') throw failure('REGISTRY_RELOAD_FAILED');
    this.current = { ...replacement, fingerprint, revision, generation: ++this.generation, loadedAt: new Date().toISOString() };
  }
  listTools() { return this.current.server.listTools(); }
  async callTool(name, args = {}) {
    // Run inspection and cancellation remain available even if Registry is broken.
    if (ADMISSION.has(name)) this.refresh();
    const snapshot = this.current;
    this.inFlight++;
    try {
      const result = await snapshot.server.callTool(name, args);
      return name === 'oma_get_capabilities' ? { ...result, registrySnapshot: {
        fingerprint: snapshot.fingerprint, generation: snapshot.generation, loadedAt: snapshot.loadedAt,
      } } : result;
    } finally { this.inFlight--; }
  }
}
module.exports = { RegistryReloadingServer };
