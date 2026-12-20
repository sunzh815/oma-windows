"use strict";
require("./windows-path.cjs");

const path = require("node:path");
const { RegistryReloadingServer } = require("../src/mcp/registry-reloading-server.js");
const { attachAvailabilityGuards } = require("../src/mcp/runtime-availability-guard.js");
const { loadAgentIntegrations } = require("../src/agents/integrations/index.js");
const { AgentRuntimeRegistry } = require("../src/execution/runtime-registry.js");
const { OmaExecutionBridge } = require("../src/execution/oma-execution-bridge.js");
const { resolveExecutionTimeoutMs } = require("../src/execution/execution-timeout.js");
const { PlanSubmissionHost } = require("../src/plan/plan-submission-host.js");
const { FileRunStore } = require("../src/plan/file-run-store.js");
const { ExternalCoordinatorGateway } = require("../src/gateway/external-coordinator-gateway.js");
const { OmaMcpServer } = require("../src/mcp/oma-mcp-server.js");
const { OmaMcpStdioTransport } = require("../src/mcp/oma-mcp-stdio.js");
const { loadRegistry } = require('../src/agents/registry/capability-registry.js');
const { buildTextReviewPackage } = require('../src/workflow/host-text-review.js');
const { createGrantResolver } = require('../src/agents/integrations/antigravity/bounded-review-grant.js');

class ControlledDelayAdapter {
  constructor(delayMs) { this.delayMs = delayMs; this.active = new Map(); }
  run(payload) {
    return new Promise((resolve) => {
      const finish = (result) => { if (!this.active.delete(payload.taskId)) return; resolve(result); };
      const timer = setTimeout(() => finish({ status: "SUCCESS", response: "CONTROLLED_DELAY_COMPLETED", usage: { input_tokens: 0, output_tokens: 0 } }), this.delayMs);
      this.active.set(payload.taskId, () => { clearTimeout(timer); finish({ status: "CANCELLED", error: { code: "CONTROLLED_DELAY_CANCELLED", message: "Controlled cancellation fixture cancelled" } }); });
    });
  }
  async cancel(runtimeTaskId) { const finish = this.active.get(runtimeTaskId); if (!finish) return false; finish(); return true; }
}

function createApplication(options = {}) {
  const root = path.resolve(__dirname, "..");
  const client = options.client || "codex-ui";
  const controlledDelayMs = Number(process.env.OMA_CONTROLLED_DELAY_MS);
  const registryPath = options.registryPath || path.join(root, 'agents/registry.json');
  let activeRegistry = options.runtimeRegistry ? null : loadRegistry(registryPath);
  let runtimeConfig = activeRegistry?.agents.antigravity?.runtime || {};
  const getBoundedReviewRoute = createGrantResolver({registryPath,getRegistry:() => activeRegistry});
  const overrides = options.antigravity || {};
  const configuredRuntime = () => overrides.registry || runtimeConfig;
  const antigravity = !options.antigravity && Number.isFinite(controlledDelayMs) && controlledDelayMs > 0
    ? { adapter: new ControlledDelayAdapter(controlledDelayMs) }
    : { registry: configuredRuntime(), textTransport: 'acp', getTextRoute: () => configuredRuntime().textRoute, getBoundedReviewRoute,
        ...(configuredRuntime().transport === 'acp' ? { defaults: { timeoutMs: 90000 } } : {}), ...overrides };
  const configuredClients = {
    "codex-ui": { coordinatorId: "codex", callerRole: "coordinator" },
    "deepseek-harness": { coordinatorId: "deepseek", callerRole: "coordinator" },
    "oma-control-center": { coordinatorId: "oma-native", type: "native", callerRole: "coordinator" },
  };
  const runtimeRegistry = options.runtimeRegistry || loadAgentIntegrations(new AgentRuntimeRegistry(), {
    antigravity,
    deepseekHarness: {
      baseUrl: process.env.DEEPSEEK_HARNESS_BRIDGE_URL,
      writableRoots: [path.join(root, "work", "agent-workspaces", "deepseek_harness")],
    },
  });
  attachAvailabilityGuards(runtimeRegistry, options.availabilityStateDir || path.join(root, "work", "runtime-health", "admission"));
  const executionTimeoutMs = resolveExecutionTimeoutMs(process.env);
  const runStoreDir = options.runStoreDir || process.env.OMA_RUN_STORE_DIR || path.join(root, "work", "run-store");
  const runStore = new FileRunStore({ dir: runStoreDir });
  return new RegistryReloadingServer({
    registryPath,
    createServer(capabilityRegistry) {
      activeRegistry = capabilityRegistry;
      runtimeConfig = capabilityRegistry.agents.antigravity?.runtime || {};
      const bridge = new OmaExecutionBridge({ runtimeRegistry, projectRoot: root, cwd: root,
        workerWorkspaceRoot: path.join(root, "work", "agent-workspaces"), maxConcurrency: 1,
        timeoutMs: executionTimeoutMs, reviewPackageFactory: options.reviewPackageFactory || buildTextReviewPackage, workerMaxRetries: 0 });
      const host = new PlanSubmissionHost(capabilityRegistry, { executionBridge: bridge, runStore });
      let executing = 0;
      const executeRun = host.executeRun.bind(host);
      host.executeRun = async (...args) => {
        executing++;
        try { return await executeRun(...args); }
        finally { executing--; }
      };
      const gateway = new ExternalCoordinatorGateway({ planHost: host, capabilityRegistry, runtimeRegistry, configuredClients });
      return { server: new OmaMcpServer({ gateway, clientContext: { client } }), isBusy: () => executing > 0 || runtimeRegistry.active.size > 0 };
    },
  });
}
if (require.main === module) new OmaMcpStdioTransport(createApplication({ client: process.argv[2] || "codex-ui" })).start();
module.exports = { createApplication };
