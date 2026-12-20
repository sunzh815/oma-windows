"use strict";

/**
 * Run persistence contract.
 *
 * `PlanSubmissionHost` depends only on this interface, never on a concrete
 * `Map`, JSON file, or database. `MemoryRunStore` preserves the original
 * in-process behaviour (and stays the default, so existing callers and tests
 * are unaffected); `FileRunStore` survives a process restart.
 *
 * The contract is deliberately **synchronous**: the host accessors that read it
 * (`getRun`, and through the gateway `getTaskResult` / `getArtifacts` /
 * `getEvents`) are synchronous today and are called that way by the existing
 * gateway tests, so an async store would force a public API change. A future
 * async backend (SQLite/remote) is a larger, separate migration.
 */

function clone(value) {
  return value === null || value === undefined ? value : JSON.parse(JSON.stringify(value));
}

class RunStore {
  /** Persist a complete run record, replacing any existing record with the same id. */
  putRun() { throw new Error("RunStore.putRun must be implemented"); }

  /** Read one run record, or `null` when it is unknown. Returns a detached copy. */
  getRun() { throw new Error("RunStore.getRun must be implemented"); }

  /** List known run ids. Unreadable records must be skipped, never thrown. */
  listRuns() { throw new Error("RunStore.listRuns must be implemented"); }

  /** Remove one run record. Returns whether a record was removed. */
  deleteRun() { throw new Error("RunStore.deleteRun must be implemented"); }

  /**
   * Read-modify-write one run record.
   * @param runId - target run.
   * @param mutate - receives a mutable copy; may mutate in place and/or return
   *   the record to persist.
   * @returns the persisted record, or `null` when the run is unknown.
   */
  updateRun(runId, mutate) {
    if (typeof mutate !== "function") throw new TypeError("updateRun requires a mutation function");
    const current = this.getRun(runId);
    if (!current) return null;
    const updated = mutate(current) || current;
    this.putRun(updated);
    return clone(updated);
  }
}

class MemoryRunStore extends RunStore {
  constructor() {
    super();
    this.runs = new Map();
  }

  putRun(run) {
    if (!run || typeof run.runId !== "string" || !run.runId) throw new TypeError("A run with a runId is required");
    this.runs.set(run.runId, clone(run));
    return clone(run);
  }

  getRun(runId) {
    const record = this.runs.get(runId);
    return record ? clone(record) : null;
  }

  listRuns() {
    return [...this.runs.keys()].sort();
  }

  deleteRun(runId) {
    return this.runs.delete(runId);
  }
}

module.exports = { MemoryRunStore, RunStore, clone };
