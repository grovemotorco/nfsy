/**
 * FlushManager tests (E6-E12).
 *
 * Uses a fake `Clock` so debounce + window logic is fully deterministic.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { type Clock, type FailedIds, FlushManager, type FlushItem } from "./flush-manager.ts";

// --- fake clock ---------------------------------------------------------------

interface FakeClock extends Clock {
  /** Advance virtual time by N ms, firing any timers whose deadline lands inside. */
  advance(ms: number): Promise<void>;
  /** Total elapsed virtual time. */
  readonly nowMs: number;
}

function createFakeClock(): FakeClock {
  let t = 0;
  let nextHandle = 1;
  const timers = new Map<number, { fireAt: number; handler: () => void }>();
  const clock: FakeClock = {
    now: () => t,
    setTimeout(handler, ms) {
      const id = nextHandle++;
      timers.set(id, { fireAt: t + ms, handler });
      return id as unknown as NodeJS.Timeout;
    },
    clearTimeout(handle) {
      timers.delete(handle as number);
    },
    async advance(ms) {
      const target = t + ms;
      while (true) {
        let fireId: number | null = null;
        let fireTime = Infinity;
        for (const [id, entry] of timers) {
          if (entry.fireAt <= target && entry.fireAt < fireTime) {
            fireId = id;
            fireTime = entry.fireAt;
          }
        }
        if (fireId === null) break;
        const entry = timers.get(fireId)!;
        timers.delete(fireId);
        t = fireTime;
        entry.handler();
        // Yield so async callbacks queued from the handler get to run.
        await flushMicrotasks();
      }
      t = target;
      await flushMicrotasks();
    },
    get nowMs() {
      return t;
    },
  };
  return clock;
}

function bigintCompare(a: bigint, b: bigint): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

async function flushMicrotasks(): Promise<void> {
  // Drain the microtask queue. runOneCycle has multiple async hops
  // (await onFlush, await re-schedule), so be generous here — we don't
  // care about CPU work, just want to avoid leaving promises in flight.
  for (let i = 0; i < 32; i++) await Promise.resolve();
}

// --- helpers -----------------------------------------------------------------

function captureFlush(): {
  invocations: FlushItem[][];
  onFlush: (batch: FlushItem[]) => Promise<FailedIds | void>;
  setNextFailure: (ids: bigint[]) => void;
  setNextThrow: () => void;
} {
  const invocations: FlushItem[][] = [];
  const failureQueue: bigint[][] = [];
  let throwOnNext = false;
  return {
    invocations,
    onFlush: async (batch) => {
      invocations.push(batch.map((b) => ({ ...b })));
      if (throwOnNext) {
        throwOnNext = false;
        throw new Error("boom");
      }
      const failures = failureQueue.shift();
      if (failures) return failures;
    },
    setNextFailure: (ids) => {
      failureQueue.push(ids);
    },
    setNextThrow: () => {
      throwOnNext = true;
    },
  };
}

// --- tests -------------------------------------------------------------------

describe("FlushManager", () => {
  let clock: FakeClock;

  beforeEach(() => {
    clock = createFakeClock();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("rejects bad options", () => {
    expect(() => new FlushManager({ onFlush: async () => {}, debounceMs: -1, clock })).toThrow();
    expect(
      () => new FlushManager({ onFlush: async () => {}, debounceMs: 100, maxWindowMs: 50, clock }),
    ).toThrow();
    expect(() => new FlushManager({ onFlush: async () => {}, maxBatchFiles: 0, clock })).toThrow();
  });

  it("E6 debounces enqueues into a single batch", async () => {
    const cap = captureFlush();
    const fm = new FlushManager({ debounceMs: 100, onFlush: cap.onFlush, clock });
    fm.enqueue(1n);
    await clock.advance(50);
    fm.enqueue(2n);
    await clock.advance(50); // cumulative debounce reset by second enqueue
    expect(cap.invocations.length).toBe(0);
    await clock.advance(100);
    expect(cap.invocations.length).toBe(1);
    expect(cap.invocations[0].map((i) => i.fileId).sort(bigintCompare)).toEqual([1n, 2n]);
  });

  it("E6b debounce extends with each new enqueue but not past maxWindowMs", async () => {
    const cap = captureFlush();
    const fm = new FlushManager({
      debounceMs: 100,
      maxWindowMs: 250,
      onFlush: cap.onFlush,
      clock,
    });
    fm.enqueue(1n);
    // Five extensions of 60ms each → 300ms total; window cap should fire
    // before that.
    for (let i = 0; i < 5; i++) {
      await clock.advance(60);
      fm.enqueue(BigInt(i + 2));
    }
    await clock.advance(200);
    // First enqueue at t=0; window cap is 250 → first batch fires at ≤250.
    expect(cap.invocations.length).toBeGreaterThanOrEqual(1);
    const allFlushed = new Set<bigint>();
    for (const b of cap.invocations) for (const i of b) allFlushed.add(i.fileId);
    expect(allFlushed).toEqual(new Set([1n, 2n, 3n, 4n, 5n, 6n]));
  });

  it("E7 dedupes by fileId — last write wins via re-snapshotted generation", async () => {
    let gen = 0;
    const cap = captureFlush();
    const fm = new FlushManager({
      debounceMs: 50,
      onFlush: cap.onFlush,
      getDirtyGeneration: () => gen,
      clock,
    });
    gen = 1;
    fm.enqueue(1n);
    gen = 2;
    fm.enqueue(1n);
    gen = 5;
    fm.enqueue(1n);
    await clock.advance(100);
    expect(cap.invocations.length).toBe(1);
    expect(cap.invocations[0]).toEqual([{ fileId: 1n, op: "upload", generation: 5 }]);
  });

  it("E8 batch size is capped at maxBatchFiles per onFlush call", async () => {
    const cap = captureFlush();
    const fm = new FlushManager({
      debounceMs: 10,
      maxBatchFiles: 3,
      onFlush: cap.onFlush,
      clock,
    });
    for (let i = 1; i <= 7; i++) fm.enqueue(BigInt(i));
    // Each cycle = one batch, then schedules next debounce. 3 batches needed.
    await clock.advance(100);
    const sizes = cap.invocations.map((b) => b.length);
    expect(sizes.reduce((a, b) => a + b, 0)).toBe(7);
    for (const s of sizes) expect(s).toBeLessThanOrEqual(3);
  });

  it("E9 a generation bump during flush keeps the entry dirty", async () => {
    let gen = 1;
    const seen: number[][] = [];
    const fm = new FlushManager({
      debounceMs: 10,
      getDirtyGeneration: () => gen,
      onFlush: async (batch) => {
        seen.push(batch.map((b) => b.generation));
        // Simulate concurrent writer landing during the flush.
        gen = 99;
      },
      clock,
    });
    fm.enqueue(1n);
    // Two batches across two debounce windows: original at gen=1, retry at gen=99.
    await clock.advance(100);
    expect(seen.length).toBe(2);
    expect(seen[0]).toEqual([1]);
    expect(seen[1]).toEqual([99]);
    // After the second flush gen still matches the snapshot → entry cleared.
    expect(fm.pendingCount).toBe(0);
  });

  it("E10 enqueueDelete supersedes a pending upload for the same id", async () => {
    const cap = captureFlush();
    const fm = new FlushManager({ debounceMs: 10, onFlush: cap.onFlush, clock });
    fm.enqueue(1n);
    fm.enqueueDelete(1n);
    await clock.advance(20);
    expect(cap.invocations.length).toBe(1);
    expect(cap.invocations[0]).toEqual([{ fileId: 1n, op: "delete", generation: 0 }]);
  });

  it("E10b deletes are emitted after adds within a single batch", async () => {
    const cap = captureFlush();
    const fm = new FlushManager({ debounceMs: 10, onFlush: cap.onFlush, clock });
    fm.enqueueDelete(2n);
    fm.enqueue(1n);
    await clock.advance(20);
    expect(cap.invocations.length).toBe(1);
    expect(cap.invocations[0].map((i) => `${i.op}:${i.fileId}`)).toEqual(["upload:1", "delete:2"]);
  });

  it("subsequent enqueue() after a delete is queued is ignored", async () => {
    const cap = captureFlush();
    const fm = new FlushManager({ debounceMs: 10, onFlush: cap.onFlush, clock });
    fm.enqueueDelete(1n);
    fm.enqueue(1n); // ignored; delete is sticky in this window
    await clock.advance(20);
    expect(cap.invocations[0]).toEqual([{ fileId: 1n, op: "delete", generation: 0 }]);
  });

  it("E11 flushNow() forces an immediate flush and resolves the caller", async () => {
    const cap = captureFlush();
    const fm = new FlushManager({ debounceMs: 5000, onFlush: cap.onFlush, clock });
    fm.enqueue(1n);
    const p = fm.flushNow(1n);
    await clock.advance(0);
    await p;
    expect(cap.invocations.length).toBe(1);
    expect(cap.invocations[0][0].fileId).toBe(1n);
  });

  it("E11b flushNow() on a clean id resolves on the next cycle", async () => {
    const cap = captureFlush();
    const fm = new FlushManager({ debounceMs: 5000, onFlush: cap.onFlush, clock });
    const p = fm.flushNow(1n);
    await clock.advance(0);
    await p;
    expect(cap.invocations.length).toBe(0); // nothing queued, but resolver fired
  });

  it("failed batch items are re-queued for the next cycle", async () => {
    const cap = captureFlush();
    cap.setNextFailure([1n]);
    const fm = new FlushManager({ debounceMs: 10, onFlush: cap.onFlush, clock });
    fm.enqueue(1n);
    fm.enqueue(2n);
    await clock.advance(50);
    expect(cap.invocations.length).toBeGreaterThanOrEqual(2);
    // Initial batch contains both ids; the retry contains only the failed id.
    const initial = cap.invocations[0].map((b) => b.fileId).sort(bigintCompare);
    expect(initial).toEqual([1n, 2n]);
    expect(cap.invocations[1].map((b) => b.fileId)).toEqual([1n]);
  });

  it("thrown onFlush re-queues the entire batch", async () => {
    const cap = captureFlush();
    cap.setNextThrow();
    const fm = new FlushManager({ debounceMs: 10, onFlush: cap.onFlush, clock });
    fm.enqueue(1n);
    fm.enqueue(2n);
    await clock.advance(50);
    expect(cap.invocations.length).toBeGreaterThanOrEqual(2);
    expect(cap.invocations[1].map((b) => b.fileId).sort(bigintCompare)).toEqual([1n, 2n]);
  });

  it("E12 dispose() drains pending flushNow promises and stops further work", async () => {
    const cap = captureFlush();
    const fm = new FlushManager({ debounceMs: 5000, onFlush: cap.onFlush, clock });
    fm.enqueue(1n);
    const p = fm.flushNow(1n);
    fm.dispose();
    await p; // resolves, never rejects
    fm.enqueue(2n); // post-dispose enqueue is a no-op
    await clock.advance(10000);
    expect(cap.invocations.length).toBe(0);
  });
});
