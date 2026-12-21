"use strict";

const readline = require("node:readline");

class OmaMcpStdioTransport {
  constructor(mcpServer, { input = process.stdin, output = process.stdout } = {}) { this.mcpServer = require('./agy-routing').withTextSelection(mcpServer); this.input = input; this.output = output; }
  async handle(request) {
    if (request?.method === "initialize") return this.#response(request.id, { protocolVersion: request.params?.protocolVersion || "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "oma-external-coordinator-gateway", version: "0.1.0" } });
    if (request?.method === "tools/list") return this.#response(request.id, { tools: this.mcpServer.listTools() });
    if (request?.method === "tools/call") {
      try { const result = await this.mcpServer.callTool(request.params?.name, request.params?.arguments || {}); return this.#response(request.id, { content: [{ type: "text", text: JSON.stringify(result) }] }); }
      catch (error) { return this.#error(request.id, -32000, error.message, error.code); }
    }
    if (request?.id === undefined) return null;
    return this.#error(request.id, -32601, "Method not found");
  }
  start() { const lines = readline.createInterface({ input: this.input, crlfDelay: Infinity }); lines.on("line", (line) => { void this.#dispatch(line); }); return lines; }
  async #dispatch(line) { try { const response = await this.handle(JSON.parse(line)); if (response) this.output.write(`${JSON.stringify(response)}\n`); } catch (error) { this.output.write(`${JSON.stringify(this.#error(null, -32700, error.message))}\n`); } }
  #response(id, result) { return { jsonrpc: "2.0", id, result }; }
  #error(id, code, message, data) { return { jsonrpc: "2.0", id, error: { code, message, ...(data ? { data } : {}) } }; }
}

module.exports = { OmaMcpStdioTransport };
