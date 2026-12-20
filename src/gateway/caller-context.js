"use strict";

class GatewayError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

function resolveCallerContext(input, configuredClients) {
  if (!input || typeof input.client !== "string" || !input.client) throw new GatewayError("CALLER_CONTEXT_REQUIRED", "A configured client identity is required");
  const configured = configuredClients?.[input.client];
  if (!configured) throw new GatewayError("CALLER_IDENTITY_DENIED", `Client is not configured: ${input.client}`);
  if (input.coordinatorId && input.coordinatorId !== configured.coordinatorId) throw new GatewayError("CALLER_IDENTITY_DENIED", "Coordinator identity does not match configured client identity");
  if (input.callerRole && input.callerRole !== configured.callerRole) throw new GatewayError("CALLER_IDENTITY_DENIED", "Caller role does not match configured client identity");
  return Object.freeze({ coordinatorId: configured.coordinatorId, type: configured.type || "external", client: input.client, sessionId: typeof input.sessionId === "string" ? input.sessionId : null, callerRole: configured.callerRole });
}

module.exports = { GatewayError, resolveCallerContext };
