"use strict";

const { AntigravityAcpAdapter, BASE, SCOPE } = require("./acp-adapter");
const { createProductionAdapter } = require("./session-production");
const { createBoundedReviewCandidate } = require("./acp-bounded-review-candidate");
const { createBoundedReviewDelivery } = require("./acp-bounded-review-delivery");

function blockedHealth(block) {
  return { status: "ERROR", error: { code: "AGENT_RUNTIME_UNAVAILABLE", reason: block.code, message: block.message },
    runtimeHealth: { status: "UNAVAILABLE", lastTransitionAt: block.observedAt,
      lastFailure: { code: block.code, at: block.observedAt } } };
}

function routeSummary(health) {
  const available = health.dispatchAvailable ?? (health.ok === true || health.status === "SUCCESS");
  return { available, reason: available ? null : health.details?.reason || health.error?.reason || health.error?.code || "RUNTIME_UNAVAILABLE" };
}

function isTextTask(task, context) {
  const role = context.metadata?.role ?? task.metadata?.role;
  return (role === "owner" || role === "researcher")
    && !task.executionProfile && !task.metadata?.workerContract && !task.metadata?.reviewPackage
    && !task.metadata?.nestedOmaRun
    && (context.requirements || []).every(capability => BASE.includes(capability));
}

function createAntigravityAdapter(options = {}) {
  if (options.adapter) return options.adapter;
  if (options.registry?.transport === "acp") return new AntigravityAcpAdapter(options);
  const native = createProductionAdapter(options);
  const getRoute = options.getTextRoute || (() => options.registry?.textRoute);
  const selectedTextTransport = () => {
    const transport = getRoute()?.transport ?? options.textTransport ?? "direct-process";
    if (!["direct-process", "acp"].includes(transport)) throw new Error("Unknown Antigravity text transport");
    return transport;
  };
  if (!options.getTextRoute && selectedTextTransport() === "direct-process") return native;

  // An approval for the native adapter (or for qualification) is not an ACP text grant.
  const acp = new AntigravityAcpAdapter({ ...options, registry: {}, qualification: false,
    getProfileId: () => getRoute()?.profile ?? SCOPE.profile,
    approvedConfigBinding: () => getRoute()?.configBinding });
  const getApprovedReview = options.getBoundedReviewRoute || (() => null);
  const candidate = createBoundedReviewCandidate({workRoot:acp.workRoot,healthCheck:() => acp.healthCheck()});
  const review = createBoundedReviewDelivery({candidate,getApprovedRoute:getApprovedReview});
  const usesReview = task => task.executionProfile === "reviewer_safe" && selectedTextTransport() === "acp" && Boolean(getApprovedReview());
  const active = new Map();
  return {
    get textTransport() { return selectedTextTransport(); },
    transportForTask: (task, context) => usesReview(task) || isTextTask(task, context) ? selectedTextTransport() : "direct-process",
    getRuntimeHealth: transport => transport === "acp" ? acp.getRuntimeHealth() : native.getRuntimeHealth(),
    async healthCheck({ blockedTransports = {} } = {}) {
      const primary = blockedTransports["direct-process"] ? blockedHealth(blockedTransports["direct-process"]) : await native.healthCheck();
      const printHealth = routeSummary(primary);
      const textTransport = selectedTextTransport();
      if (textTransport === "direct-process") return { ...primary, transportHealth: { "direct-process": printHealth } };
      const text = blockedTransports.acp ? blockedHealth(blockedTransports.acp) : acp.healthCheck();
      const acpHealth = routeSummary(text);
      const acpOnly = !printHealth.available && acpHealth.available;
      const approvedReview = acpHealth.available && getApprovedReview();
      return { ...(acpOnly ? text : primary), ...(acpHealth.available && text.runtime ? {runtime: text.runtime} : {}), dispatchAvailable: printHealth.available || acpHealth.available,
        ...(!printHealth.available ? { dispatchableCapabilities: acpOnly ? [...BASE,...(approvedReview?.capabilities || [])] : [],
          dispatchableProfiles: approvedReview ? ["reviewer_safe"] : [] } : {}),
        transportHealth: { "direct-process": printHealth, acp: acpHealth },
        textRoute: { transport: textTransport, ...acpHealth } };
    },
    async runTask(task, context = {}) {
      if (active.has(task.taskId)) {
        return { status: "ERROR", error: { code: "DUPLICATE_ACTIVE_TASK", message: "Task is already executing" } };
      }
      const transport = this.transportForTask(task, context);
      const selected = transport === "acp" ? (usesReview(task) ? review : acp) : native;
      active.set(task.taskId, selected);
      try {
        const result = await selected.runTask(task, context);
        return { ...result, metadata: { ...result.metadata, transport } };
      } finally { active.delete(task.taskId); }
    },
    cancel(taskId) { return active.get(taskId)?.cancel(taskId) ?? false; },
  };
}

module.exports = { createAntigravityAdapter };
