"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { ScopedFileBroker } = require("../src/agents/integrations/antigravity/scoped-file-broker.js");

function main() {
  const [contractPath, auditPath, guardPath] = process.argv.slice(2);
  if (!contractPath || !auditPath || !guardPath) throw new Error("Host contract, audit and native guard paths are required");
  const contract = JSON.parse(fs.readFileSync(contractPath, "utf8"));
  const relative = path.relative(path.resolve(contract.workspace), path.resolve(contractPath));
  if (!relative.startsWith("..") && !path.isAbsolute(relative)) throw new Error("HOST_CONTRACT_INSIDE_WORKSPACE");
  const broker = new ScopedFileBroker(contract, { guardPath, auditPath });
  const lifecycle = event => fs.appendFileSync(auditPath, JSON.stringify({ at: new Date().toISOString(), event, pid: process.pid, parentPid: process.ppid }) + "\n");
  lifecycle("broker_started");
  process.once("exit", () => lifecycle("broker_exited"));
  let pending = "", initialized = false;
  const send = value => process.stdout.write(JSON.stringify(value) + "\n");
  const timer = setTimeout(() => { broker.cancel(); process.stdin.destroy(); process.exitCode = 2; }, Math.max(1, Math.min(90000, broker.expiresAt - Date.now())));
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", chunk => {
    pending += chunk;
    if (Buffer.byteLength(pending) > 65536) { broker.cancel(); process.stdin.destroy(); clearTimeout(timer); process.exitCode = 2; return; }
    const lines = pending.split(/\r?\n/); pending = lines.pop();
    for (const line of lines.filter(Boolean)) {
      let q;
      try { q = JSON.parse(line); } catch { send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Invalid JSON" } }); continue; }
      if (!q || typeof q !== "object" || Array.isArray(q) || q.jsonrpc !== "2.0" || typeof q.method !== "string"
        || q.id !== undefined && q.id !== null && typeof q.id !== "string" && typeof q.id !== "number") {
        send({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid request" } }); continue;
      }
      if (q.id === undefined) continue;
      let result;
      if (q.method === "initialize") { initialized = true; result = { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "oma_workspace", version: "0.1.0" } }; }
      else if (initialized && q.method === "tools/list") result = { tools: broker.listTools() };
      else if (initialized && q.method === "tools/call") {
        const value = broker.callTool(q.params?.name, q.params?.arguments || {});
        result = { content: [{ type: "text", text: JSON.stringify(value) }], isError: !value.ok };
      } else if (q.method === "ping") result = {};
      else { send({ jsonrpc: "2.0", id: q.id, error: { code: -32601, message: "Unavailable method" } }); continue; }
      send({ jsonrpc: "2.0", id: q.id, result });
    }
  });
  process.stdin.on("end", () => { broker.cancel(); clearTimeout(timer); });
}
if (require.main === module) { try { main(); } catch { process.stderr.write("SCOPED_BROKER_START_FAILED\n"); process.exitCode = 1; } }
module.exports = { main };
