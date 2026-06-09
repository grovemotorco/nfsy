import { describe, expect, it } from "vitest";

import { NFS_PROGRAM } from "../nfs/types.ts";
import { DuplicateRequestCache, isMutatingCall } from "./drc.ts";

const MOUNT_PROGRAM = 100005;
const NFSPROC3_REMOVE = 12;
const NFSPROC3_WRITE = 7;
const NFSPROC3_LOOKUP = 3;

describe("isMutatingCall", () => {
  it("flags NFS mutating procedures", () => {
    expect(isMutatingCall(NFS_PROGRAM, NFSPROC3_REMOVE)).toBe(true);
    expect(isMutatingCall(NFS_PROGRAM, NFSPROC3_WRITE)).toBe(true);
  });

  it("does not flag read-only NFS procedures", () => {
    expect(isMutatingCall(NFS_PROGRAM, NFSPROC3_LOOKUP)).toBe(false);
  });

  it("does not flag MOUNT procedures", () => {
    expect(isMutatingCall(MOUNT_PROGRAM, 1)).toBe(false);
  });
});

describe("DuplicateRequestCache", () => {
  const bytes = (n: number): Uint8Array => new Uint8Array([n]);
  const clock = { now: 1_000 };
  const makeDrc = (options?: { maxEntries?: number; ttlMs?: number }): DuplicateRequestCache =>
    new DuplicateRequestCache({
      maxEntries: options?.maxEntries,
      ttlMs: options?.ttlMs,
      now: () => clock.now,
    });

  it("returns null for missing key", () => {
    const drc = makeDrc();
    expect(
      drc.lookup(drc.key("gen-a", "client-a", 1, NFS_PROGRAM, 3, NFSPROC3_REMOVE, "a")),
    ).toBeNull();
  });

  it("replays a completed reply verbatim", () => {
    const drc = makeDrc();
    const key = drc.key("gen-a", "client-a", 7, NFS_PROGRAM, 3, NFSPROC3_REMOVE, "a");
    drc.complete(key, bytes(42));
    expect(drc.lookup(key)).toEqual(bytes(42));
    // Retransmit N more times — each returns the same cached bytes.
    expect(drc.lookup(key)).toEqual(bytes(42));
    expect(drc.lookup(key)).toEqual(bytes(42));
  });

  it("concurrent retransmit shares the in-flight promise", async () => {
    const drc = makeDrc();
    const key = drc.key("gen-a", "client-a", 9, NFS_PROGRAM, 3, NFSPROC3_WRITE, "a");
    let resolveInner!: (v: Uint8Array) => void;
    const pending = new Promise<Uint8Array>((resolve) => {
      resolveInner = resolve;
    });
    drc.beginPending(key, pending);
    const retransmit = drc.lookup(key);
    expect(retransmit).toBeInstanceOf(Promise);
    resolveInner(bytes(1));
    expect(await (retransmit as Promise<Uint8Array>)).toEqual(bytes(1));
    drc.complete(key, bytes(1));
    expect(drc.lookup(key)).toEqual(bytes(1));
  });

  it("abort drops an in-flight entry so retries re-run", () => {
    const drc = makeDrc();
    const key = drc.key("gen-a", "client-a", 3, NFS_PROGRAM, 3, NFSPROC3_REMOVE, "a");
    drc.beginPending(key, Promise.resolve(bytes(0)));
    drc.abort(key);
    expect(drc.lookup(key)).toBeNull();
  });

  it("LRU-evicts the oldest completed entry when the cache is full", () => {
    const drc = makeDrc({ maxEntries: 3 });
    drc.complete(drc.key("gen-a", "client-a", 1, NFS_PROGRAM, 3, NFSPROC3_REMOVE, "a"), bytes(1));
    drc.complete(drc.key("gen-a", "client-a", 2, NFS_PROGRAM, 3, NFSPROC3_REMOVE, "b"), bytes(2));
    drc.complete(drc.key("gen-a", "client-a", 3, NFS_PROGRAM, 3, NFSPROC3_REMOVE, "c"), bytes(3));
    // Touch #2 so #1 becomes oldest.
    void drc.lookup(drc.key("gen-a", "client-a", 2, NFS_PROGRAM, 3, NFSPROC3_REMOVE, "b"));
    drc.complete(drc.key("gen-a", "client-a", 4, NFS_PROGRAM, 3, NFSPROC3_REMOVE, "d"), bytes(4));
    expect(
      drc.lookup(drc.key("gen-a", "client-a", 1, NFS_PROGRAM, 3, NFSPROC3_REMOVE, "a")),
    ).toBeNull();
    expect(
      drc.lookup(drc.key("gen-a", "client-a", 2, NFS_PROGRAM, 3, NFSPROC3_REMOVE, "b")),
    ).toEqual(bytes(2));
    expect(
      drc.lookup(drc.key("gen-a", "client-a", 4, NFS_PROGRAM, 3, NFSPROC3_REMOVE, "d")),
    ).toEqual(bytes(4));
  });

  it("distinguishes different request bodies under the same xid", () => {
    const drc = makeDrc();
    const a = drc.key("gen-a", "client-a", 7, NFS_PROGRAM, 3, NFSPROC3_REMOVE, "body-a");
    const b = drc.key("gen-a", "client-a", 7, NFS_PROGRAM, 3, NFSPROC3_REMOVE, "body-b");
    drc.complete(a, bytes(1));
    expect(drc.lookup(a)).toEqual(bytes(1));
    expect(drc.lookup(b)).toBeNull();
  });

  it("distinguishes different clients reusing the same xid and body", () => {
    const drc = makeDrc();
    const a = drc.key("gen-a", "client-a", 7, NFS_PROGRAM, 3, NFSPROC3_REMOVE, "body-a");
    const b = drc.key("gen-a", "client-b", 7, NFS_PROGRAM, 3, NFSPROC3_REMOVE, "body-a");
    drc.complete(a, bytes(1));
    expect(drc.lookup(a)).toEqual(bytes(1));
    expect(drc.lookup(b)).toBeNull();
  });

  it("distinguishes daemon generations reusing the same xid, body, and client", () => {
    const drc = makeDrc();
    const a = drc.key("gen-a", "client-a", 7, NFS_PROGRAM, 3, NFSPROC3_REMOVE, "body-a");
    const b = drc.key("gen-b", "client-a", 7, NFS_PROGRAM, 3, NFSPROC3_REMOVE, "body-a");
    drc.complete(a, bytes(1));
    expect(drc.lookup(a)).toEqual(bytes(1));
    expect(drc.lookup(b)).toBeNull();
  });

  it("expires completed replies after the retransmit window", () => {
    const drc = makeDrc({ ttlMs: 50 });
    const key = drc.key("gen-a", "client-a", 11, NFS_PROGRAM, 3, NFSPROC3_REMOVE, "a");
    drc.complete(key, bytes(9));
    expect(drc.lookup(key)).toEqual(bytes(9));
    clock.now += 51;
    expect(drc.lookup(key)).toBeNull();
  });
});
