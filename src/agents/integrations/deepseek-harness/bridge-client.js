"use strict";

class DeepSeekHarnessBridgeError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = "DeepSeekHarnessBridgeError";
    this.code = code;
    this.details = details;
  }
}

class DeepSeekHarnessBridgeClient {
  constructor({ baseUrl = process.env.DEEPSEEK_HARNESS_BRIDGE_URL || "http://127.0.0.1:8765", fetchImpl = globalThis.fetch } = {}) {
    if (typeof fetchImpl !== "function") throw new TypeError("A fetch implementation is required");
    this.baseUrl = String(baseUrl).replace(/\/$/, "");
    this.fetch = fetchImpl;
  }

  async health({ signal } = {}) { return this.#request("/health", { signal }); }
  async createSession(payload, { signal } = {}) {
    const { workspace, ...rest } = payload || {};
    return this.#request("/session", { method: "POST", payload: { ...rest, cwd: workspace }, signal });
  }
  async runTask(payload, { signal } = {}) {
    const { workspace, ...rest } = payload || {};
    return this.#request("/task", { method: "POST", payload: { ...rest, cwd: workspace }, signal });
  }
  async getTask(taskId, { signal } = {}) { return this.#request(`/task/${encodeURIComponent(taskId)}`, { signal }); }
  async cancelSession(sessionId, { signal } = {}) { return this.#request(`/session/${encodeURIComponent(sessionId)}/cancel`, { method: "POST", payload: {}, signal }); }
  async promptSession(sessionId, prompt, { timeoutSeconds = 300, signal } = {}) {
    return this.#request(`/session/${encodeURIComponent(sessionId)}/prompt`, { method: "POST", payload: { prompt, timeout_seconds: timeoutSeconds }, signal });
  }

  async #request(path, { method = "GET", payload, signal } = {}) {
    let response;
    try {
      response = await this.fetch(`${this.baseUrl}${path}`, {
        method,
        headers: payload === undefined ? undefined : { "content-type": "application/json" },
        body: payload === undefined ? undefined : JSON.stringify(payload),
        signal,
      });
    } catch (cause) {
      if (cause?.name === "AbortError") throw cause;
      throw new DeepSeekHarnessBridgeError("BRIDGE_UNREACHABLE", cause?.message || "DeepSeek Harness Bridge is unreachable");
    }
    let text;
    try { text = await response.text(); }
    catch (cause) {
      if (signal?.aborted) throw cause;
      throw new DeepSeekHarnessBridgeError("BRIDGE_UNREACHABLE", "Connection closed before the bridge receipt was received");
    }
    let value = null;
    try { value = text ? JSON.parse(text) : {}; } catch { throw new DeepSeekHarnessBridgeError("BRIDGE_PROTOCOL_ERROR", "Bridge returned invalid JSON", { status: response.status, text }); }
    if (!response.ok) throw new DeepSeekHarnessBridgeError("BRIDGE_HTTP_ERROR", value?.detail || `Bridge HTTP ${response.status}`, { status: response.status, value });
    return value;
  }
}

module.exports = { DeepSeekHarnessBridgeClient, DeepSeekHarnessBridgeError };
