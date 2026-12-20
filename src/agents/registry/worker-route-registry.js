"use strict";

// Runtime-specific releases are materialized only by their registered Host
// integration. Clients that do not load it keep the original Registry view.
const providers=[require("../integrations/antigravity/acp-worker-features").runtimeWorkerRegistry];
function applyWorkerRoutes(registry,runtimes,store) {
  return providers.reduce((view,apply)=>apply(view,runtimes,store),registry);
}
function prepareWorkerAdmission(host) {
  const {installAcpSessionPreflight}=require("../integrations/antigravity/acp-session-preflight");
  installAcpSessionPreflight(host.dispatchPolicy,host.runStore);
}
module.exports={applyWorkerRoutes,prepareWorkerAdmission};
