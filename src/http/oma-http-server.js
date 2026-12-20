"use strict";

const http = require("node:http");

function json(response, status, value) { response.writeHead(status, { "content-type": "application/json; charset=utf-8" }); response.end(`${JSON.stringify(value)}\n`); }
function readJson(request) { return new Promise((resolve, reject) => { let body = ""; request.setEncoding("utf8"); request.on("data", (chunk) => { body += chunk; if (body.length > 1_000_000) reject(Object.assign(new Error("Request body too large"), { code: "REQUEST_TOO_LARGE" })); }); request.on("end", () => { try { resolve(body ? JSON.parse(body) : {}); } catch { reject(Object.assign(new Error("Invalid JSON"), { code: "INVALID_JSON" })); } }); request.on("error", reject); }); }

function createOmaHttpServer({ gateway }) {
  if (!gateway) throw new TypeError("gateway is required");
  return http.createServer(async (request, response) => {
    try {
      const context = { client: request.headers["x-oma-client"], sessionId: request.headers["x-oma-session"] };
      const url = new URL(request.url, "http://127.0.0.1"); const path = url.pathname; const method = request.method;
      if (method === "GET" && path === "/api/capabilities") return json(response, 200, await gateway.getCapabilities(context));
      if (method === "POST" && path === "/api/plans/validate") return json(response, 200, gateway.validatePlan(context, (await readJson(request)).plan));
      if (method === "POST" && path === "/api/runs") return json(response, 200, await gateway.runPlan(context, (await readJson(request)).plan));
      const match = /^\/api\/runs\/([^/]+)(?:\/(cancel|tasks\/([^/]+)|artifacts|events))?$/.exec(path);
      if (!match) return json(response, 404, { code: "NOT_FOUND" });
      const [, runId, action, taskId] = match;
      if (method === "GET" && !action) return json(response, 200, gateway.getRun(context, runId));
      if (method === "POST" && action === "cancel") return json(response, 200, await gateway.cancelRun(context, runId));
      if (method === "GET" && action === "artifacts") return json(response, 200, gateway.getArtifacts(context, runId));
      if (method === "GET" && action === "events") return json(response, 200, gateway.getEvents(context, runId));
      if (method === "GET" && taskId) return json(response, 200, gateway.getTaskResult(context, runId, taskId));
      return json(response, 405, { code: "METHOD_NOT_ALLOWED" });
    } catch (error) { return json(response, error.code === "CALLER_IDENTITY_DENIED" || error.code === "COORDINATOR_PERMISSION_DENIED" ? 403 : 400, { code: error.code || "GATEWAY_ERROR", message: error.message }); }
  });
}

function listenLocalhost(server, port = 0) { return new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", () => { server.off("error", reject); resolve(server.address()); }); }); }

module.exports = { createOmaHttpServer, listenLocalhost };
