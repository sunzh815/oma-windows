"use strict";

const fs = require("node:fs");
const {setTimeout: delay} = require("node:timers/promises");
const {tools} = require("../src/agents/integrations/antigravity/acp-read-fixture");

const phases = ["write_broker_started", "mcp_initialize_received", "mcp_initialize_response_written",
  "mcp_initialized_received", "mcp_tools_list_received", "mcp_tools_list_response_written"];

// The task gets a fresh Host-owned audit path. Only newline-committed rows
// count: the broker can be in the middle of an append when a poll reads it.
function readHandshakeRows(file) {
  let data;
  try { data = fs.readFileSync(file, "utf8"); }
  catch (error) { if (error.code === "ENOENT") return []; throw error; }
  return data.split("\n").slice(0, -1).filter(Boolean).map(line => JSON.parse(line));
}

function catalogPid(rows, agentPid, contractHash) {
  const handshake = rows.filter(row => phases.includes(row.event));
  if (rows.some(row => row.event === "write_broker_exited")) throw Error("ACP_READ_BROKER_EXITED");
  if (!handshake.length) return null;
  const pid = handshake[0].pid;
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid === agentPid ||
      handshake.some((row, index) => row.event !== phases[index] || row.pid !== pid ||
        row.parentPid !== agentPid || (index > 0 && row.contractHash !== contractHash))) {
    throw Error("ACP_READ_BROKER_HANDSHAKE_INVALID");
  }
  if (handshake.length < phases.length) return null;
  const names = handshake.at(-1).toolNames;
  if (!Array.isArray(names) || names.length !== tools.length || !tools.every(name => names.includes(name))) {
    throw Error("ACP_READ_BROKER_CATALOG_MISMATCH");
  }
  return pid;
}

async function waitForReadCatalog({file, agentPid, contractHash, check, waitMs = 3000}) {
  const until = performance.now() + waitMs;
  for (;;) {
    check();
    const pid = catalogPid(readHandshakeRows(file), agentPid, contractHash);
    if (pid !== null) return pid;
    const remaining = until - performance.now();
    if (remaining <= 0) throw Error("ACP_READ_BROKER_CATALOG_NOT_READY");
    await delay(Math.min(50, remaining));
  }
}

module.exports = {waitForReadCatalog, catalogPid};
