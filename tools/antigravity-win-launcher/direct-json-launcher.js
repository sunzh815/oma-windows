"use strict";

const { execFile, spawn } = require("node:child_process");
const { promisify } = require("node:util");
const { detectInteractiveState, redactDiagnosticText } = require("../../src/agents/integrations/antigravity/runtime-signals.js");

const execFileAsync = promisify(execFile);
const agyPath = process.env.AGY_PATH || require("../../src/antigravity-executable.js").resolveAntigravityExecutable().executable;

function emit(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function normalizeTimeout(timeoutMs) {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > 600_000) return 30_000;
  return timeoutMs;
}

async function killTree(pid) {
  if (!pid) return;
  try {
    await execFileAsync("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, timeout: 10_000 });
  } catch {
    // The target may have exited between timeout detection and taskkill.
  }
}

async function readRequest() {
  let raw = "";
  for await (const chunk of process.stdin) raw += chunk;
  return raw.trim();
}

async function main() {
  const raw = await readRequest();
  const request = JSON.parse(raw);
  if (!request || typeof request.id !== "string" || typeof request.prompt !== "string") {
    throw new Error("Request must contain string fields: id and prompt");
  }

  const timeoutMs = normalizeTimeout(request.timeoutMs);
  const printTimeout = `${Math.ceil(timeoutMs / 1_000)}s`;
  const toolFreeReview = request.toolFreeReview === true;
  const args = ["--print", request.prompt, "--output-format", toolFreeReview ? "stream-json" : "json", "--print-timeout", printTimeout];
  if (typeof request.model === "string" && request.model) args.push("--model", request.model);
  if (typeof request.effort === "string" && request.effort) args.push("--effort", request.effort);
  if (toolFreeReview) {
    // `--mode plan` and `--disable-slash-commands` both stall AGY's stream-json
    // terminal event for bounded review prompts. Sandbox preserves the host
    // restriction while stream events remain the authoritative tool-use audit.
    args.push("--sandbox");
    if (typeof request.jsonSchema === "string" && request.jsonSchema) args.push("--json-schema", request.jsonSchema);
  }

  const started = Date.now();
  const child = spawn(agyPath, args, {
    cwd: typeof request.cwd === "string" && request.cwd ? request.cwd : process.cwd(),
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  let stdout = "";
  let stderr = "";
  let completed = false;
  let authTerminalizing = false;

  const finish = (result) => {
    if (completed) return;
    completed = true;
    clearTimeout(watchdog);
    emit({ id: request.id, durationMs: Date.now() - started, ...result });
  };

  const watchdog = setTimeout(async () => {
    await killTree(child.pid);
    finish({ status: "TIMEOUT", response: "", conversationId: null, usage: null, exitCode: null, error: `Exceeded ${timeoutMs}ms watchdog` });
  }, timeoutMs);

  const terminalizeInteractiveState = async (detected) => {
    if (completed || authTerminalizing) return;
    authTerminalizing = true;
    await killTree(child.pid);
    finish({ status: "ERROR", response: "", conversationId: null, usage: null, exitCode: null, error: `AGY_${detected.status}: explicit interactive/auth evidence observed`, observability: { mode: toolFreeReview ? "stream-json" : "json", interactiveState: detected.status, authEvidence: detected.evidence } });
  };

  child.stdout.on("data", (chunk) => { const value = String(chunk); stdout += value; const detected = detectInteractiveState(value); if (detected) void terminalizeInteractiveState(detected); });
  child.stderr.on("data", (chunk) => { const value = String(chunk); stderr += value; const detected = detectInteractiveState(stderr.slice(-65536)); if (detected) void terminalizeInteractiveState(detected); });

  child.once("error", (error) => {
    finish({ status: "ERROR", response: "", conversationId: null, usage: null, exitCode: null, error: error.message });
  });

  child.once("close", (exitCode) => {
    if (completed) return;
    if (authTerminalizing) return;
    try {
      const payload = toolFreeReview ? parseToolFreeStream(stdout) : JSON.parse(stdout.trim());
      const response = typeof payload.response === "string" ? payload.response : "";
      const success = exitCode === 0 && payload.status === "SUCCESS" && response.trim().length > 0;
      finish({
        status: success ? "SUCCESS" : "ERROR",
        response,
        conversationId: payload.conversation_id ?? null,
        usage: payload.usage ?? null,
        exitCode,
        error: success ? null : (redactDiagnosticText(stderr.trim()) || `Unexpected CLI result status: ${payload.status ?? "missing"}`),
        ...(toolFreeReview ? { observability: payload.observability } : {}),
      });
    } catch (error) {
      finish({
        status: "ERROR",
        response: "",
        conversationId: null,
        usage: null,
        exitCode,
        error: redactDiagnosticText(stderr.trim()) || `Invalid JSON output: ${redactDiagnosticText(error.message)}`,
      });
    }
  });
}

function isToolInvocation(event) {
  const step = event?.step_update;
  if (event?.event === "step_update" && step?.step_type === "tool" && step?.tool_name === "finish" && step?.tool_info?.name === "finish" && step?.tool_info?.parameters && typeof step.tool_info.parameters === "object" && !step.tool_info.output && !step.tool_info.error) return false;
  const type = String(event?.event || event?.step_update?.step_type || "").toLowerCase();
  if (/tool|command|permission|browser|mcp|file|shell/.test(type)) return true;
  return Boolean(step && typeof step === "object" && Object.keys(step).some((key) => /tool|command|permission|browser|mcp|file|shell/i.test(key)));
}

function parseToolFreeStream(stdout) {
  const lines = stdout.split(/\r?\n/).filter(Boolean);
  const events = lines.map((line) => JSON.parse(line));
  const resultEvent = [...events].reverse().find((entry) => entry?.event === "result");
  const result = resultEvent?.result;
  if (!result || typeof result !== "object") throw new Error("Tool-free stream did not emit a final result event");
  return {
    ...result,
    observability: {
      mode: "stream-json",
      eventCount: events.length,
      toolInvocationEvents: events.filter(isToolInvocation),
      init: events.find((entry) => entry?.event === "init")?.init || null,
    },
  };
}

main().catch((error) => {
  emit({ id: null, status: "ERROR", response: "", conversationId: null, usage: null, exitCode: null, durationMs: 0, error: redactDiagnosticText(error.message) });
  process.exitCode = 1;
});
