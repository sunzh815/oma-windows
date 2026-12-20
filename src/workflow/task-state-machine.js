"use strict";

const TaskState = Object.freeze({
  CREATED: "CREATED", PLANNED: "PLANNED", ROUTED: "ROUTED", RUNNING: "RUNNING",
  WORKER_COMPLETED: "WORKER_COMPLETED", EVIDENCE_VERIFIED: "EVIDENCE_VERIFIED", REVIEWING: "REVIEWING",
  OWNER_DECISION: "OWNER_DECISION", COMPLETED: "COMPLETED", FAILED: "FAILED", CANCELED: "CANCELED",
  BLOCKED: "BLOCKED", QUALIFICATION_STALE: "QUALIFICATION_STALE", POLICY_DENIED: "POLICY_DENIED",
});
const TERMINAL = new Set([TaskState.COMPLETED, TaskState.FAILED, TaskState.CANCELED, TaskState.BLOCKED, TaskState.QUALIFICATION_STALE, TaskState.POLICY_DENIED]);
const TRANSITIONS = new Map([
  [TaskState.CREATED, new Set([TaskState.PLANNED, TaskState.CANCELED])],
  [TaskState.PLANNED, new Set([TaskState.ROUTED, TaskState.POLICY_DENIED, TaskState.QUALIFICATION_STALE, TaskState.BLOCKED, TaskState.CANCELED])],
  [TaskState.ROUTED, new Set([TaskState.RUNNING, TaskState.POLICY_DENIED, TaskState.QUALIFICATION_STALE, TaskState.BLOCKED, TaskState.CANCELED])],
  [TaskState.RUNNING, new Set([TaskState.WORKER_COMPLETED, TaskState.FAILED, TaskState.CANCELED, TaskState.BLOCKED])],
  [TaskState.WORKER_COMPLETED, new Set([TaskState.EVIDENCE_VERIFIED, TaskState.BLOCKED, TaskState.FAILED])],
  [TaskState.EVIDENCE_VERIFIED, new Set([TaskState.REVIEWING, TaskState.OWNER_DECISION, TaskState.POLICY_DENIED, TaskState.BLOCKED])],
  [TaskState.REVIEWING, new Set([TaskState.OWNER_DECISION, TaskState.BLOCKED, TaskState.FAILED, TaskState.POLICY_DENIED])],
  [TaskState.OWNER_DECISION, new Set([TaskState.COMPLETED, TaskState.FAILED, TaskState.BLOCKED])],
]);

function clone(value) { return JSON.parse(JSON.stringify(value)); }
function assertReceipt(receipt) {
  if (!receipt || typeof receipt !== "object") throw new TypeError("A task receipt is required");
  for (const field of ["taskId", "agentId", "startedAt", "finishedAt", "status"]) if (typeof receipt[field] !== "string" || !receipt[field]) throw new TypeError(`Task receipt.${field} is required`);
  if (!Array.isArray(receipt.artifactPaths) || !Array.isArray(receipt.commandReceipts) || !Array.isArray(receipt.changedFiles)) throw new TypeError("Task receipt must contain artifactPaths, commandReceipts, and changedFiles arrays");
  return receipt;
}

class TaskStateMachine {
  constructor({ taskId, now = () => new Date().toISOString() }) {
    if (!nonEmpty(taskId)) throw new TypeError("taskId is required");
    this.taskId = taskId; this.now = now; this.state = TaskState.CREATED; this.events = [{ state: this.state, at: now(), details: {} }]; this.receipt = null;
  }

  transition(next, details = {}) {
    if (!Object.values(TaskState).includes(next)) throw new TypeError(`Unknown task state: ${next}`);
    if (TERMINAL.has(this.state)) throw new Error(`Cannot transition terminal task ${this.taskId} from ${this.state}`);
    if (!TRANSITIONS.get(this.state)?.has(next)) throw new Error(`Illegal task transition ${this.state} -> ${next}`);
    this.state = next; this.events.push({ state: next, at: this.now(), details: clone(details) }); return this.snapshot();
  }

  recordWorkerCompletion(receipt) { assertReceipt(receipt); if (receipt.taskId !== this.taskId) throw new Error("Receipt taskId does not match state machine"); this.receipt = clone(receipt); return this.transition(TaskState.WORKER_COMPLETED, { receipt: this.receipt }); }
  snapshot() { return clone({ taskId: this.taskId, state: this.state, receipt: this.receipt, events: this.events }); }
}

function nonEmpty(value) { return typeof value === "string" && value.trim().length > 0; }
module.exports = { TaskState, TaskStateMachine, assertReceipt, TERMINAL };
