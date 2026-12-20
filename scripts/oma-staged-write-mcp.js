"use strict";
const fs = require("node:fs"), path = require("node:path");
const { StagedWriteBroker } = require("../src/agents/integrations/antigravity/staged-write-broker.js");
function main() {
  const [contractPath, auditPath, readGuardPath, writeGuardPath, proposalPath] = process.argv.slice(2);
  if (![contractPath, auditPath, readGuardPath, writeGuardPath, proposalPath].every(x => typeof x === "string" && path.isAbsolute(x))) throw new Error("HOST_PATHS_REQUIRED");
  const contract = JSON.parse(fs.readFileSync(contractPath, "utf8"));
  for (const file of [contractPath, proposalPath]) {
    const rel = path.relative(path.resolve(contract.workspace), file);
    if (!rel || (!rel.startsWith("..") && !path.isAbsolute(rel))) throw new Error("HOST_STATE_INSIDE_WORKSPACE");
  }
  const broker = new StagedWriteBroker(contract, { auditPath, readGuardPath, writeGuardPath, readOnly: contract.writeFiles?.length === 0 });
  const lifecycle = (event, fields) => fs.appendFileSync(auditPath, JSON.stringify({ at: new Date().toISOString(), event, pid: process.pid, parentPid: process.ppid, ...fields }) + "\n");
  const recorded = new Set();
  function recordHandshake(event, fields) {
    if (recorded.has(event)) return;
    lifecycle(event, { contractHash: broker.contractHash, ...fields });
    recorded.add(event);
  }
  const publish = () => {
    // Host-owned directory, no file body in audit. Proposal is an untrusted artifact
    // that the Host revalidates against the immutable grant before any import.
    for (let p = path.dirname(proposalPath); ; p = path.dirname(p)) {
      if (fs.lstatSync(p).isSymbolicLink()) throw new Error("HOST_STATE_LINK_DENIED");
      if (path.dirname(p) === p) break;
    }
    if (fs.existsSync(proposalPath)) { const st = fs.lstatSync(proposalPath); if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1) throw new Error("HOST_STATE_LINK_DENIED"); }
    const temp = proposalPath + "." + process.pid + ".tmp";
    fs.writeFileSync(temp, JSON.stringify(broker.pendingForHost()), { flag: "wx" });
    fs.renameSync(temp, proposalPath);
  };
  lifecycle("write_broker_started"); publish();
  process.once("exit", () => { try { lifecycle("write_broker_exited"); } catch { /* Host treats absent cleanup as failure. */ } });
  let pending = "", initialized = false, stopped = false;
  const send = (x, onWritten) => process.stdout.write(JSON.stringify(x) + "\n", onWritten
    ? error => {
      if (error) return stop();
      try { onWritten(); } catch { stop(); }
    } : undefined);
  const stop = () => { stopped = true; broker.cancel(); process.stdin.destroy(); process.exitCode = 2; clearTimeout(timer); };
  const timer = setTimeout(stop, Math.max(1, Date.parse(contract.expiresAt) - Date.now()));
  process.stdin.setEncoding("utf8");
  process.stdin.on("error", stop);
  process.stdout.on("error", stop);
  process.stdin.on("data", chunk => {
    pending += chunk;
    if (Buffer.byteLength(pending) > 1048576) return stop();
    const lines = pending.split(/\r?\n/); pending = lines.pop();
    for (const line of lines.filter(Boolean)) {
      if (stopped) break;
      let q; try { q = JSON.parse(line); } catch { send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Invalid JSON" } }); continue; }
      if (!q || typeof q !== "object" || Array.isArray(q) || q.jsonrpc !== "2.0" || typeof q.method !== "string"
        || q.id !== undefined && q.id !== null && typeof q.id !== "string" && typeof q.id !== "number") {
        send({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid request" } }); continue;
      }
      let result, onWritten;
      try {
        if (q.id === undefined) {
          if (initialized && q.method === "notifications/initialized") recordHandshake("mcp_initialized_received");
          continue;
        }
        if (q.method === "initialize") {
          recordHandshake("mcp_initialize_received");
          initialized = true;
          result = { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "oma_workspace", version: "0.2.0-experimental" } };
          onWritten = () => recordHandshake("mcp_initialize_response_written");
        } else if (initialized && q.method === "tools/list") {
          recordHandshake("mcp_tools_list_received");
          result = { tools: broker.listTools() };
          onWritten = () => recordHandshake("mcp_tools_list_response_written", { toolNames: result.tools.map(tool => tool.name) });
        }
        else if (initialized && q.method === "tools/call") {
          const value = broker.callTool(q.params?.name, q.params?.arguments ?? {});
          if (value.ok && ["write_file", "delete_file"].includes(q.params.name)) publish();
          result = { content: [{ type: "text", text: JSON.stringify(value) }], isError: !value.ok };
        } else if (q.method === "ping") result = {};
        else { send({ jsonrpc: "2.0", id: q.id, error: { code: -32601, message: "Unavailable method" } }); continue; }
        send({ jsonrpc: "2.0", id: q.id, result }, onWritten);
      } catch { send({ jsonrpc: "2.0", id: q.id, error: { code: -32603, message: "Host broker failure" } }); stop(); }
    }
  });
  process.stdin.on("end", () => { broker.cancel(); clearTimeout(timer); });
}
if (require.main === module) { try { main(); } catch { process.stderr.write("STAGED_WRITE_BROKER_START_FAILED\n"); process.exitCode = 1; } }
module.exports = { main };
