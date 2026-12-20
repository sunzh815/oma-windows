"use strict";

const { CapabilityStatus, isRiskyCapability } = require("./status.js");

function detectRuntimeVersionChange(agent, actualVersion) {
  const previousVersion = agent.runtime.detectedVersion;
  const changed = Boolean(previousVersion && actualVersion && previousVersion !== actualVersion);
  const requiringRequalification = changed ? Object.entries(agent.capabilities)
    .filter(([capability, record]) => record.status === CapabilityStatus.VERIFIED && isRiskyCapability(capability))
    .map(([capability]) => capability) : [];
  return { type: changed ? "AGENT_RUNTIME_VERSION_CHANGED" : "AGENT_RUNTIME_VERSION_UNCHANGED", agentId: agent.id, previousVersion, actualVersion, requiringRequalification };
}

module.exports = { detectRuntimeVersionChange };
