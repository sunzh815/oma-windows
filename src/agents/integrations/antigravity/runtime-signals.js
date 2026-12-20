"use strict";

const crypto = require("node:crypto");
const http = require("node:http");
const https = require("node:https");

const AGY_NETWORK_PROBE_TARGET = Object.freeze({ host: "lh3.googleusercontent.com", port: 443 });
const AGY_CODEASSIST_PROBE_TARGET = Object.freeze({ host: "daily-cloudcode-pa.googleapis.com", port: 443 });

function redactDiagnosticText(value) {
  return String(value)
    .replace(/https?:\/\/[^\s]+/ig, "[AUTH_URL_REDACTED]")
    .replace(/(bearer\s+|token[=:]\s*|password[=:]\s*|state=|code_challenge=|authorization\s+code\s*[:=]\s*)[^\s&"']+/ig, "$1[REDACTED]")
    .replace(/\b4\/[A-Za-z0-9_-]{20,}\b/g, "[AUTH_CODE_REDACTED]");
}

// Only accept a complete CLI diagnostic line. Model prose and malformed JSON
// must not open the authentication circuit merely by mentioning a status.
function parseAgyError(value) {
  const statuses = new Set(["UNAUTHENTICATED", "PERMISSION_DENIED", "UNAVAILABLE", "RESOURCE_EXHAUSTED", "DEADLINE_EXCEEDED", "CANCELLED", "INTERNAL", "UNKNOWN"]);
  for (const line of String(value || "").split(/\r?\n/).reverse()) {
    const match = /^\s*AGY_ERROR:\s*(\{.*\})\s*$/.exec(line);
    if (!match) continue;
    let payload;
    try { payload = JSON.parse(match[1]); } catch { continue; }
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) continue;
    const status = payload.canonicalStatus ?? payload.status ?? payload.code;
    if (typeof status !== "string" || !statuses.has(status)) continue;
    return { status, retryable: typeof payload.retryable === "boolean" ? payload.retryable : null };
  }
  return null;
}

function detectInteractiveState(value) {
  const text = String(value || "");
  const structured = parseAgyError(text);
  if (structured?.status === "UNAUTHENTICATED") return { status: "AUTH_REQUIRED", evidence: "AGY_ERROR canonical status UNAUTHENTICATED" };
  if (structured?.status === "PERMISSION_DENIED") return { status: "PERMISSION_REQUIRED", evidence: "AGY_ERROR canonical status PERMISSION_DENIED" };
  const normalized = text.toLowerCase();
  const evidence = redactDiagnosticText(text).trim().slice(0, 500);
  if (/\b(?:invalid|expired)\s+session\b|\bsession\s+(?:is\s+)?(?:invalid|expired)\b/i.test(normalized)) return { status: "SESSION_INVALID", evidence };
  if (/\bpermission\s+(?:is\s+)?required\b/i.test(normalized)) return { status: "PERMISSION_REQUIRED", evidence };
  if (/\b(?:paste|enter|provide)\s+(?:the\s+)?(?:authorization|verification|device)\s+code\b|\bpress\s+enter\b/i.test(normalized)) return { status: "INTERACTIVE_INPUT_REQUIRED", evidence };
  if (/\b(?:login|log in|sign in|authenticate|authentication|authorization)\s+(?:is\s+)?required\b|\bwaiting\s+for\s+authentication\b|\bopen\s+(?:a\s+)?browser\b|\bauthentication\s+(?:failed|timed out)\b/i.test(normalized)) return { status: "AUTH_REQUIRED", evidence };
  return null;
}

function summarizeArgv(argv = []) {
  const values = Array.isArray(argv) ? argv.map(String) : [];
  return {
    flags: values.filter((value) => value.startsWith("-")).map((value) => value.split("=")[0]),
    positionalCount: values.filter((value) => !value.startsWith("-")).length,
    fingerprint: crypto.createHash("sha256").update(values.join("\u0000")).digest("hex"),
    promptBytes: values.reduce((total, value, index) => total + (values[index - 1] === "--print" || values[index - 1] === "--prompt" ? Buffer.byteLength(value, "utf8") : 0), 0),
  };
}

function redactDiagnosticValue(value) {
  if (typeof value === "string") return redactDiagnosticText(value);
  if (Array.isArray(value)) return value.map(redactDiagnosticValue);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, nested]) => [key, redactDiagnosticValue(nested)]));
  return value;
}

function isLocationEligibilityRejection(message) {
  return typeof message === "string" && /^(?:error:\s*)?Eligibility check failed:\s*Your current account is not eligible for (?:Antigravity|Gemini Code Assist for individuals),? because it is not currently available in your location\.?$/i.test(message.trim());
}

function classifyAntigravityError(message, status = "ERROR") {
  const text = String(message || "").toLowerCase();
  const detected = detectInteractiveState(message);
  if (detected) return `AGY_${detected.status}`;
  const structured = /\bAGY_(AUTH_REQUIRED|SESSION_INVALID|INTERACTIVE_INPUT_REQUIRED|PERMISSION_REQUIRED)\b/i.exec(String(message || ""));
  if (structured) return `AGY_${structured[1].toUpperCase()}`;
  if (status === "TIMEOUT" || text.includes("watchdog") || text.includes("timed out")) return "AGY_TIMEOUT";
  if (status === "CANCELLED" || text.includes("cancelled") || text.includes("canceled")) return "AGY_CANCELLED";
  const diagnostic = parseAgyError(message);
  if (diagnostic) return ({ UNAVAILABLE: "AGY_TRANSIENT_NETWORK_ERROR", RESOURCE_EXHAUSTED: "AGY_RATE_LIMITED", DEADLINE_EXCEEDED: "AGY_TIMEOUT", CANCELLED: "AGY_CANCELLED", INTERNAL: "AGY_PROVIDER_ERROR", UNKNOWN: "UNKNOWN_AGY_ERROR" })[diagnostic.status] || "UNKNOWN_AGY_ERROR";
  if ((text.includes("eligibility") || text.includes("loadcodeassist")) && (text.includes("eof") || text.includes("connection reset") || text.includes("broken pipe"))) return "ELIGIBILITY_TRANSPORT_EOF";
  // Redacted URLs do not identify the eligibility stage. A provider request
  // can fail after model output; keep that distinct from an eligibility retry.
  if (/\b(?:api error|request failed|post|http)\b/.test(text) && /\b(?:eof|connection reset|broken pipe)\b/.test(text)) return "AGY_TRANSIENT_NETWORK_ERROR";
  if (text.includes("eligibility") && (text.includes("timeout") || text.includes("network") || text.includes("userinfo") || text.includes("profile") || text.includes("connectex"))) return "AGY_TRANSIENT_NETWORK_ERROR";
  if (text.includes("network") || text.includes("proxy") || text.includes("econn") || text.includes("enotfound") || text.includes("socket hang up") || text.includes("etimedout")) return "AGY_TRANSIENT_NETWORK_ERROR";
  if (text.includes("eligibility")) return "AGY_ELIGIBILITY_ERROR";
  if (text.includes("auth") || text.includes("login") || text.includes("credential")) return "AGY_AUTH_ERROR";
  if (text.includes("permission") || text.includes("access denied") || text.includes("forbidden")) return "AGY_PERMISSION_ERROR";
  return "UNKNOWN_AGY_ERROR";
}

function resolveAgyEnvironment(baseEnv = process.env) {
  const env = { ...baseEnv };
  // A governed child must not replace its qualified executable mid-run.
  // Official CLI opt-out; applies only to this child, never the user's profile.
  env.AGY_CLI_DISABLE_AUTO_UPDATE = "true";
  return env;
}

function configuredProxy(env = process.env) {
  const raw = env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy || env.ALL_PROXY || env.all_proxy;
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const parsed = new URL(raw);
    if (!new Set(["http:", "https:"]).has(parsed.protocol) || !parsed.hostname) return null;
    return parsed;
  } catch { return null; }
}

function publicProxyIdentity(proxy) {
  if (!proxy) return null;
  const port = proxy.port || (proxy.protocol === "https:" ? "443" : "80");
  return { protocol: proxy.protocol, hostname: proxy.hostname, port: Number(port) };
}

function probeAgyProxy(env = process.env, { timeoutMs = 2_500, target = AGY_NETWORK_PROBE_TARGET, signal = null } = {}) {
  const proxy = configuredProxy(env);
  const proxyIdentity = publicProxyIdentity(proxy);
  if (!proxy) return Promise.resolve({ ready: false, code: "AGY_PROXY_NOT_CONFIGURED", proxy: null, target: { ...target } });
  if (signal?.aborted) return Promise.resolve({ ready: false, code: "AGY_PROXY_ABORTED", proxy: proxyIdentity, target: { ...target } });
  const transport = proxy.protocol === "https:" ? https : http;
  const proxyPort = Number(proxy.port || (proxy.protocol === "https:" ? 443 : 80));
  const headers = { Host: `${target.host}:${target.port}` };
  if (proxy.username || proxy.password) headers["Proxy-Authorization"] = `Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString("base64")}`;
  return new Promise((resolve) => {
    let settled = false;
    let request = null;
    const onAbort = () => {
      if (request) {
        try { request.destroy(); } catch {}
      }
      finish(false, "AGY_PROXY_ABORTED");
    };
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
    const finish = (ready, code, statusCode = null) => {
      if (settled) return;
      settled = true;
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve({ ready, code, statusCode, proxy: proxyIdentity, target: { ...target } });
    };
    try {
      request = transport.request({ method: "CONNECT", hostname: proxy.hostname, port: proxyPort, path: `${target.host}:${target.port}`, headers, timeout: timeoutMs });
    } catch { finish(false, "AGY_PROXY_PROBE_ERROR"); return; }
    request.once("connect", (response, socket) => {
      const ready = response.statusCode === 200;
      socket.destroy();
      finish(ready, ready ? "AGY_PROXY_READY" : "AGY_PROXY_CONNECT_REJECTED", response.statusCode || null);
    });
    request.once("response", (response) => { response.resume(); finish(false, "AGY_PROXY_CONNECT_REJECTED", response.statusCode || null); });
    request.once("timeout", () => { request.destroy(); finish(false, "AGY_PROXY_PROBE_TIMEOUT"); });
    request.once("error", (error) => {
      if (signal?.aborted) finish(false, "AGY_PROXY_ABORTED");
      else finish(false, "AGY_PROXY_UNAVAILABLE");
    });
    request.end();
  });
}

async function probeAgyEndpoints(env = process.env, options = {}) {
  if (options.signal?.aborted) return { ready: false, code: "AGY_PROXY_ABORTED", proxy: null, target: { ...AGY_NETWORK_PROBE_TARGET } };
  const p1 = await probeAgyProxy(env, { ...options, target: AGY_NETWORK_PROBE_TARGET });
  if (!p1.ready) return p1;
  if (options.signal?.aborted) return { ready: false, code: "AGY_PROXY_ABORTED", proxy: p1.proxy, target: { ...AGY_CODEASSIST_PROBE_TARGET } };
  const p2 = await probeAgyProxy(env, { ...options, target: AGY_CODEASSIST_PROBE_TARGET });
  // Both targets are required. Never replace a failed provider probe with the
  // successful profile probe, which would falsely declare the route ready.
  return { ...p2, checks: [p1, p2] };
}

module.exports = {
  AGY_CODEASSIST_PROBE_TARGET,
  AGY_NETWORK_PROBE_TARGET,
  classifyAntigravityError,
  configuredProxy,
  detectInteractiveState,
  isLocationEligibilityRejection,
  parseAgyError,
  probeAgyEndpoints,
  probeAgyProxy,
  publicProxyIdentity,
  redactDiagnosticText,
  redactDiagnosticValue,
  resolveAgyEnvironment,
  summarizeArgv,
};
