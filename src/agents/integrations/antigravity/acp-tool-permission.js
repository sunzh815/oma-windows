"use strict";

const { randomBytes, createHash } = require("node:crypto");
const { isDeepStrictEqual } = require("node:util");

function createAcpToolServerName(scope) {
  if (!/^[a-z][a-z0-9]{0,23}$/.test(scope)) throw new TypeError("Invalid ACP server scope");
  return `oma_${scope}_${randomBytes(16).toString("hex")}`;
}

const plain = value => value !== null && typeof value === "object"
  && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
const fields = (value, allowed) => plain(value) && Object.keys(value).every(k => allowed.includes(k));
const id = value => typeof value === "string" && value.length > 0 && value.length <= 256;
const cancelled = () => ({ outcome: { outcome: "cancelled" } });
const callFields = ["sessionUpdate", "toolCallId", "name", "args", "rawInput", "status", "kind", "title", "locations", "content", "rawOutput"];

// AGY 1.5.21 describes a machine call twice. toolSummary is optional display metadata.
function businessArguments(value) {
  if (!plain(value)) throw Error("INVALID_ARGUMENTS");
  const result = structuredClone(value);
  if (Object.hasOwn(result, "toolSummary")) {
    if (typeof result.toolSummary !== "string" || result.toolSummary.length > 2048) throw Error("INVALID_ARGUMENTS");
    delete result.toolSummary;
  }
  return result;
}

function onceOption(options) {
  if (!Array.isArray(options) || options.length !== 2) return null;
  if (!options.every(o => fields(o, ["kind", "optionId", "name"]) && id(o.optionId) && typeof o.name === "string")) return null;
  const allow = options.find(o => o.kind === "allow_once");
  const deny = options.find(o => o.kind === "reject_once");
  return allow && deny && allow.optionId !== deny.optionId ? allow.optionId : null;
}

class AcpToolPermission {
  #session;
  #operations = new Map();
  #calls = new Map();
  #requestIds = new Set();
  #closed = false;
  #audit;

  // The Host owns the validators. Each must check the complete operation against
  // the immutable task grant, including any required prior broker receipt.
  constructor({ sessionId, serverName, operations, audit }) {
    if (!id(sessionId) || !/^oma_[a-z][a-z0-9]{0,23}_[a-f0-9]{32}$/.test(serverName)
        || !plain(operations) || !Object.keys(operations).length || typeof audit !== "function") throw Error("INVALID_PERMISSION_CONTEXT");
    for (const [tool, validate] of Object.entries(operations)) {
      if (!/^[a-z][a-z0-9_]{0,63}$/.test(tool) || typeof validate !== "function") throw Error("INVALID_TOOL_CONTRACT");
      this.#operations.set(`mcp_${serverName}_${tool}`, { tool, validate });
    }
    this.#session = sessionId;
    this.#audit = audit;
  }

  #record(code, callId, tool = null) {
    try {
      const receipt = this.#audit({ code, tool, callRef: id(callId) ? createHash("sha256").update(callId).digest("hex").slice(0, 24) : null });
      if (receipt === false || (receipt && typeof receipt.then === "function")) {
        if (receipt && typeof receipt.catch === "function") receipt.catch(() => {});
        this.close();
        return false;
      }
      return true;
    } catch {
      this.close();
      return false;
    }
  }

  #stop(reason, callId) {
    this.close();
    this.#record(reason, callId);
    return false;
  }

  // ACP updates may be sparse. Accumulate each individually present machine
  // field only if it agrees with every previously observed value for this ID.
  #bind(state, input) {
    if (!fields(input, callFields) || !id(input.toolCallId)) return false;
    if (["kind", "title"].some(key => key in input && typeof input[key] !== "string")
        || ["content", "locations"].some(key => key in input && !Array.isArray(input[key]))
        || (!state.selected && input.rawOutput != null)) return false;
    if (input.name !== undefined) {
      if (!this.#operations.has(input.name) || (state.name && state.name !== input.name)) return false;
      state.name = input.name;
    }
    for (const key of ["args", "rawInput"]) {
      if (!(key in input)) continue;
      const args = businessArguments(input[key]);
      if (state.business !== undefined && !isDeepStrictEqual(args, state.business)) return false;
      state.business = args;
      state[key] = true;
    }
    return true;
  }

  observe(params) {
    if (this.#closed) return false;
    const u = params?.update;
    try {
      if (!fields(params, ["sessionId", "update"]) || params.sessionId !== this.#session || !id(u?.toolCallId)
          || !["tool_call", "tool_call_update"].includes(u.sessionUpdate)) return this.#stop("INVALID_TOOL_EVENT", u?.toolCallId);
      let state = this.#calls.get(u.toolCallId);
      if (u.sessionUpdate === "tool_call") {
        if (state || this.#calls.size >= 128) return this.#stop("DUPLICATE_OR_EXCESS_CALL", u.toolCallId);
        state = { selected: false, terminal: false };
        this.#calls.set(u.toolCallId, state);
      }
      if (!state || state.terminal || !this.#bind(state, u)) return this.#stop("UNBOUND_TOOL_EVENT", u.toolCallId);
      if (u.status === "completed" || u.status === "failed") {
        if (!state.selected) return this.#stop("TOOL_TERMINAL_WITHOUT_PERMISSION", u.toolCallId);
        state.terminal = true;
      } else if (u.status !== undefined && !["pending", "in_progress"].includes(u.status)) {
        return this.#stop("INVALID_TOOL_STATUS", u.toolCallId);
      }
      return true;
    } catch {
      return this.#stop("INVALID_TOOL_EVENT", u?.toolCallId);
    }
  }

  decide(params, requestId) {
    if (this.#closed) return cancelled();
    const call = params?.toolCall;
    const deny = code => { this.#stop(code, call?.toolCallId); return cancelled(); };
    try {
      if (!fields(params, ["sessionId", "toolCall", "options"]) || params.sessionId !== this.#session
          || !(id(requestId) || Number.isSafeInteger(requestId)) || this.#requestIds.has(requestId)) return deny("INVALID_PERMISSION_REQUEST");
      const state = this.#calls.get(call?.toolCallId);
      const option = onceOption(params.options);
      if (!state || state.selected || state.terminal || !state.args || !state.rawInput || !state.name || !option) return deny("PERMISSION_NOT_BOUND");
      if (!fields(call, callFields) || call.name !== state.name || !Object.hasOwn(call, "args") || !Object.hasOwn(call, "rawInput")
          || !["tool_call", "tool_call_update"].includes(call.sessionUpdate) || !["pending", "in_progress"].includes(call.status)
          || !this.#bind({ ...state }, call)) return deny("PERMISSION_EVENT_MISMATCH");
      const op = this.#operations.get(state.name);
      if (op.validate(structuredClone(state.business)) !== true) return deny("OPERATION_OUTSIDE_CONTRACT");
      // Consume the grant before emitting an allow response. Audit failure also revokes the session.
      state.selected = true;
      this.#requestIds.add(requestId);
      if (!this.#record("ALLOW_ONCE", call.toolCallId, op.tool)) return cancelled();
      return { outcome: { outcome: "selected", optionId: option } };
    } catch {
      return deny("INVALID_PERMISSION_REQUEST");
    }
  }

  close() {
    this.#closed = true;
    this.#calls.clear();
    this.#requestIds.clear();
  }
}

module.exports = { createAcpToolServerName, AcpToolPermission };
