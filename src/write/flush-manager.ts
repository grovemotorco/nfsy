/**
 * FlushManager — debounced background flusher for buffered writes/deletes.
 *
 * Coalesces a stream of `enqueue` calls into one durable batch per debounce
 * window. Useful for any provider that wants to defer durability work behind
 * UNSTABLE WRITEs (i.e. nearly all providers). Optional — backends that
 * durably apply writes synchronously in `write()` may skip the flush manager.
 *
 * Flow per `fileId`:
 *  1. `enqueue(id)` registers a pending flush. The first enqueue starts
 *     a timer for `debounceMs`. Subsequent enqueues within that window
 *     extend the deadline up to `maxWindowMs` after the first enqueue.
 *  2. When the timer fires we batch up to `maxBatchFiles` ids and call
 *     the supplied `onFlush(batch)` once. Adds (uploads) come first, then
 *     deletes — preserves "no delete-before-upload" ordering across
 *     concurrent operations.
 *  3. For each id, we snapshot `dirtyGeneration` via `getDirtyGeneration`
 *     before invoking the flush, and only clear the pending entry if the
 *     generation matched at completion. A racing writer that lands during
 *     the upload bumps the generation; the next debounce cycle picks it up.
 *
 * `enqueueDelete(id)` wins over `enqueue(id)` for the same id within the
 * same window: a pending add is upgraded to a delete. Once a delete is
 * queued, further `enqueue(id)` calls are ignored until the delete flushes.
 *
 * `flushNow(id)` cancels the pending debounce and flushes the requested id
 * immediately (still goes through the normal `onFlush` callback so callers
 * have one persistence pathway).
 *
 * `dispose()` cancels timers and rejects pending `flushNow` promises.
 *
 * The manager is single-threaded by virtue of the JS event loop. It does
 * not protect against re-entrant `enqueue` from within `onFlush`.
 */

import type { FileId } from "../provider/types.ts";

export type FlushOp = "upload" | "delete";

export interface FlushItem {
  fileId: FileId;
  op: FlushOp;
  /** Snapshot of `dirtyGeneration` at the moment the item was scheduled. */
  generation: number;
}

export interface FlushManagerOptions {
  /** Maximum wait after first enqueue before forcing flush. Default 2000. */
  debounceMs?: number;
  /** Hard ceiling from first enqueue to flush, even if more enqueues arrive. Default 30000. */
  maxWindowMs?: number;
  /** Maximum items per onFlush() invocation. Default 500. */
  maxBatchFiles?: number;
  /**
   * Called for each fileId ahead of flush. Returns the buffer's current
   * `dirtyGeneration`; the manager uses this snapshot to detect concurrent
   * writers and avoid clearing dirty state on stale completions.
   *
   * For deletes the result is ignored.
   */
  getDirtyGeneration?: (fileId: FileId) => number;
  /**
   * Persist this batch. Adds first, then deletes. May resolve with a list
   * of ids that failed; failed ids stay queued for the next attempt with
   * their original (or higher) generation.
   */
  onFlush: (batch: FlushItem[]) => Promise<FailedIds | void>;
  /** Optional clock (test seam). Defaults to Date.now / setTimeout. */
  clock?: Clock;
}

export type FailedIds = readonly FileId[];

export interface Clock {
  now(): number;
  setTimeout(handler: () => void, ms: number): NodeJS.Timeout | number;
  clearTimeout(handle: NodeJS.Timeout | number): void;
}

const REAL_CLOCK: Clock = {
  now: () => Date.now(),
  setTimeout: (h, ms) => setTimeout(h, ms),
  clearTimeout: (h) => clearTimeout(h as NodeJS.Timeout),
};

interface PendingEntry {
  op: FlushOp;
  generation: number;
  enqueuedAt: number;
}

export class FlushManager {
  readonly #debounceMs: number;
  readonly #maxWindowMs: number;
  readonly #maxBatchFiles: number;
  readonly #getGen: (fileId: FileId) => number;
  readonly #onFlush: (batch: FlushItem[]) => Promise<FailedIds | void>;
  readonly #clock: Clock;

  readonly #pending = new Map<FileId, PendingEntry>();
  /** Wall-clock of the first still-pending enqueue; resets when flush starts. */
  #windowStart: number | null = null;
  #timer: NodeJS.Timeout | number | null = null;
  /** Pending flushNow() resolvers, keyed by fileId, awaited after the next batch. */
  readonly #flushNowResolvers = new Map<FileId, Array<() => void>>();
  #disposed = false;

  constructor(options: FlushManagerOptions) {
    this.#debounceMs = options.debounceMs ?? 2000;
    this.#maxWindowMs = options.maxWindowMs ?? 30000;
    this.#maxBatchFiles = options.maxBatchFiles ?? 500;
    this.#getGen = options.getDirtyGeneration ?? (() => 0);
    this.#onFlush = options.onFlush;
    this.#clock = options.clock ?? REAL_CLOCK;

    if (this.#debounceMs < 0) throw new Error("debounceMs must be >= 0");
    if (this.#maxWindowMs < this.#debounceMs) {
      throw new Error("maxWindowMs must be >= debounceMs");
    }
    if (this.#maxBatchFiles <= 0) throw new Error("maxBatchFiles must be > 0");
  }

  get pendingCount(): number {
    return this.#pending.size;
  }

  /** Queue an upload (or refresh an existing one with the latest generation). */
  enqueue(fileId: FileId): void {
    if (this.#disposed) return;
    const existing = this.#pending.get(fileId);
    if (existing?.op === "delete") {
      // A delete was already scheduled — ignore; delete-after-write is
      // resolved by the existing entry.
      return;
    }
    const generation = this.#getGen(fileId);
    this.#pending.set(fileId, {
      op: "upload",
      generation,
      enqueuedAt: this.#clock.now(),
    });
    this.#scheduleTimer();
  }

  /** Queue a delete. Wins over a pending upload for the same id. */
  enqueueDelete(fileId: FileId): void {
    if (this.#disposed) return;
    this.#pending.set(fileId, {
      op: "delete",
      generation: 0, // generation is irrelevant for deletes
      enqueuedAt: this.#clock.now(),
    });
    this.#scheduleTimer();
  }

  /**
   * Force an immediate flush for `fileId`. Returns a promise that resolves
   * after the batch containing this id completes. If the id is not pending,
   * resolves on the next batch (no-op flush).
   */
  flushNow(fileId: FileId): Promise<void> {
    if (this.#disposed) return Promise.resolve();
    return new Promise((resolve) => {
      const list = this.#flushNowResolvers.get(fileId) ?? [];
      list.push(resolve);
      this.#flushNowResolvers.set(fileId, list);
      this.#cancelTimer();
      this.#scheduleTimer(0);
    });
  }

  /** Tear down. Cancels timer and resolves any pending flushNow callers. */
  dispose(): void {
    this.#disposed = true;
    this.#cancelTimer();
    this.#pending.clear();
    for (const list of this.#flushNowResolvers.values()) {
      for (const r of list) r();
    }
    this.#flushNowResolvers.clear();
  }

  // --- internals -------------------------------------------------------------

  #scheduleTimer(forcedDelay?: number): void {
    if (this.#disposed) return;
    if (this.#pending.size === 0 && this.#flushNowResolvers.size === 0) return;

    const now = this.#clock.now();
    if (this.#windowStart === null) this.#windowStart = now;

    const deadlineFromFirst = this.#windowStart + this.#maxWindowMs;
    const deadlineFromNow = now + this.#debounceMs;
    const deadline = Math.min(deadlineFromFirst, deadlineFromNow);
    const delay = forcedDelay ?? Math.max(0, deadline - now);

    this.#cancelTimer();
    this.#timer = this.#clock.setTimeout(() => {
      this.#timer = null;
      void this.#runOneCycle();
    }, delay);
  }

  #cancelTimer(): void {
    if (this.#timer !== null) {
      this.#clock.clearTimeout(this.#timer);
      this.#timer = null;
    }
  }

  async #runOneCycle(): Promise<void> {
    if (this.#disposed) return;
    // Reset the window so the next enqueue burst starts a fresh debounce.
    this.#windowStart = null;

    // One cycle = one onFlush invocation. Re-queued items wait for the
    // next debounce so a flapping provider doesn't spin-loop the manager.
    const adds: FlushItem[] = [];
    const deletes: FlushItem[] = [];
    for (const [fileId, entry] of this.#pending) {
      if (adds.length + deletes.length >= this.#maxBatchFiles) break;
      const item: FlushItem = {
        fileId,
        op: entry.op,
        // Re-snapshot generation at the cusp of flush so we catch the
        // freshest writer rather than the one that originally enqueued.
        generation: entry.op === "upload" ? this.#getGen(fileId) : 0,
      };
      if (entry.op === "upload") adds.push(item);
      else deletes.push(item);
    }

    const batch = [...adds, ...deletes];
    const batchIds = new Set(batch.map((b) => b.fileId));

    // Pull the snapshotted entries out of #pending so concurrent enqueues
    // during the flush don't double-dip; failed/regenerated items are
    // re-added below.
    const removedSnapshots = new Map<FileId, PendingEntry>();
    for (const item of batch) {
      const entry = this.#pending.get(item.fileId);
      if (entry) {
        removedSnapshots.set(item.fileId, entry);
        this.#pending.delete(item.fileId);
      }
    }

    let failedIds: ReadonlySet<FileId> = new Set();
    if (batch.length > 0) {
      try {
        const result = await this.#onFlush(batch);
        if (result && result.length > 0) failedIds = new Set(result);
      } catch {
        // Treat the whole batch as failed; re-queue everything.
        failedIds = batchIds;
      }
    }

    // Re-queue failed items and uploads whose generation moved during flush.
    for (const item of batch) {
      if (failedIds.has(item.fileId)) {
        const snap = removedSnapshots.get(item.fileId);
        if (snap) this.#pending.set(item.fileId, snap);
        continue;
      }
      if (item.op === "upload") {
        const currentGen = this.#getGen(item.fileId);
        if (currentGen !== item.generation) {
          this.#pending.set(item.fileId, {
            op: "upload",
            generation: currentGen,
            enqueuedAt: this.#clock.now(),
          });
        }
      }
    }

    // Resolve flushNow() waiters that landed in this batch.
    for (const id of batchIds) {
      const waiters = this.#flushNowResolvers.get(id);
      if (waiters) {
        this.#flushNowResolvers.delete(id);
        for (const w of waiters) w();
      }
    }
    // Drain flushNow waiters for ids that aren't (and weren't) pending —
    // they get a no-op resolve as soon as a cycle completes.
    for (const [id, waiters] of this.#flushNowResolvers) {
      if (!this.#pending.has(id)) {
        this.#flushNowResolvers.delete(id);
        for (const w of waiters) w();
      }
    }

    // Anything still pending (re-queued or never made the batch) waits for
    // the next debounce window.
    if (this.#pending.size > 0 || this.#flushNowResolvers.size > 0) {
      this.#scheduleTimer();
    }
  }
}
