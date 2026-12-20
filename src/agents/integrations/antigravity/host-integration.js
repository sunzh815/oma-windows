"use strict";

const { antigravityIntegration: original } = require("./index");
const { defineAgentIntegration } = require("../integration-contract");
const { createAntigravityAdapter } = require("./text-route");

function createHostAdapter(options = {}) {
  if (options.adapter || options.registry?.transport === "acp") return createAntigravityAdapter(options);
  const configured = options.getTextRoute || (() => options.registry?.textRoute);
  const getTextRoute = () => {
    const route = configured();
    if (!route || route.transport !== "acp") return route;
    const { approvedTextConfigBinding } = require("./acp-text-config-compatibility");
    return { ...route, configBinding: approvedTextConfigBinding(route.configBinding, options.configProvider) };
  };
  if (!options.getTextRoute && !configured()) return createAntigravityAdapter(options);
  const base = createAntigravityAdapter({ ...options, getTextRoute });
  const scoped = require("./acp-read-host-route").withScopedReadRoute(base, options.acpScopedRead);
  return require("./acp-worker-features").withAcpWorkerFeatures(scoped, options);
}

const antigravityIntegration = defineAgentIntegration({ ...original, adapterFactory: createHostAdapter });
module.exports = { antigravityIntegration, createHostAdapter };
