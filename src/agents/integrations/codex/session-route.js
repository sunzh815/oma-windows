"use strict";

const path = require("node:path");
const { CodexTaskSession } = require("./task-session");
const { HOST_BRIDGE_DISPATCH } = require("../../capability/bridge-dispatch");
const { normalizeSessionContract, sessionScopeAllowed, scope } = require("../../../execution/session-contract");

function installSessionRoute(adapter, options = {}) {
  if (process.platform !== scope.platform) return adapter;
  const run = adapter.runTask.bind(adapter), cancel = adapter.cancel.bind(adapter);
  const active = new Map();
  adapter.supportsSessionContract = true;
  adapter.cancel = async id => {
    const controller = active.get(id);
    if (!controller) return cancel(id);
    controller.abort(); return true;
  };
  adapter.runTask = async (task, context = {}) => {
    const contract = task.metadata?.sessionContract;
    if (!contract && !context.requirements?.includes("persistent_session")) return run(task, context);
    const error = code => ({ status: "ERROR", error: { code, message: code } });
    if (!contract || !context[HOST_BRIDGE_DISPATCH] || context.agentId !== "codex" || !context.runId || !context.taskId
        || !sessionScopeAllowed({ ...task.metadata, executionProfile: task.executionProfile, requirements: context.requirements })
        || task.metadata?.reviewPackage || task.metadata?.resolvedExecutionProfile) return error("SESSION_HOST_SCOPE_REQUIRED");
    const { followUps } = normalizeSessionContract(contract);
    const service = new CodexTaskSession({ stateRoot: path.join(__dirname, "../../../../work/codex-task-sessions"), executable: options.executable });
    const controller = new AbortController(), stop = () => controller.abort();
    active.set(task.taskId, controller);
    context.abortSignal?.addEventListener("abort", stop, { once: true });
    if (context.abortSignal?.aborted) stop();
    const deadline = performance.now() + Math.min(task.timeoutMs ?? scope.maxDurationMs, scope.maxDurationMs);
    const receipts = [];
    const usage = { input_tokens: 0, output_tokens: 0 };
    let usageKnown = true;
    try {
      let result;
      for (const prompt of [task.prompt, ...followUps]) {
        const timeoutMs = Math.floor(deadline - performance.now());
        if (timeoutMs < 1) return { status: "TIMEOUT", error: { code: "SESSION_DEADLINE", message: "Session deadline reached" }, metadata: { sessionTurns: receipts } };
        result = await service.turn({ action: receipts.length ? "resume" : "start", runId: context.runId, taskId: context.taskId,
          owner: context.agentId, workspace: task.cwd, timeoutMs }, prompt, { signal: controller.signal });
        const meta = result.metadata || {};
        receipts.push({ status: result.status, sessionId: meta.runtimeThreadId || null, durationMs: result.durationMs,
          clean: meta.cleanup?.complete === true && meta.cleanup.rootObserved === true, residuals: meta.cleanup?.residuals?.length ?? null,
          exitCode: meta.exitCode ?? null, exitSignal: meta.exitSignal ?? null,
          stream: meta.sessionStream || null });
        if (result.usage) { usage.input_tokens += result.usage.input_tokens; usage.output_tokens += result.usage.output_tokens; }
        else usageKnown = false;
        if (result.status !== "SUCCESS") break;
      }
      return { ...result, usage: usageKnown ? usage : null, metadata: { ...result.metadata, sessionTurns: receipts } };
    } finally {
      context.abortSignal?.removeEventListener("abort", stop); active.delete(task.taskId);
    }
  };
  return adapter;
}
module.exports = { installSessionRoute };
