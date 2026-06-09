/**
 * HandleCache tests.
 *
 * Locks in:
 *  - Forward + reverse lookup correctness
 *  - LRU eviction under capacity pressure
 *  - Index consistency on overwrite, delete, and rename
 *  - Prefix rename for directory subtrees
 */

import { describe, expect, it } from "vitest";

import { HandleCache } from "./handle-cache.ts";

describe("HandleCache", () => {
  it("throws on non-positive capacity", () => {
    expect(() => new HandleCache({ capacity: 0 })).toThrow();
    expect(() => new HandleCache({ capacity: -1 })).toThrow();
    expect(() => new HandleCache({ capacity: 1.5 })).toThrow();
  });

  it("round-trips a single (id, path) pair both ways", () => {
    const c = new HandleCache({ capacity: 4 });
    c.set(42n, "/a.txt");
    expect(c.getPath(42n)).toBe("/a.txt");
    expect(c.getId("/a.txt")).toBe(42n);
  });

  it("miss returns undefined and bumps miss counter", () => {
    const c = new HandleCache({ capacity: 4 });
    expect(c.getPath(99n)).toBeUndefined();
    expect(c.getId("/missing")).toBeUndefined();
    expect(c.stats().misses).toBe(2);
    expect(c.stats().hits).toBe(0);
  });

  it("LRU eviction drops the least recently accessed entry", () => {
    const c = new HandleCache({ capacity: 3 });
    c.set(1n, "/a");
    c.set(2n, "/b");
    c.set(3n, "/c");
    // Touch a + b so c becomes LRU.
    c.getPath(1n);
    c.getPath(2n);
    c.set(4n, "/d");
    expect(c.size).toBe(3);
    expect(c.getPath(3n)).toBeUndefined();
    expect(c.getPath(1n)).toBe("/a");
    expect(c.getPath(2n)).toBe("/b");
    expect(c.getPath(4n)).toBe("/d");
  });

  it("access via getId() also refreshes LRU order", () => {
    const c = new HandleCache({ capacity: 2 });
    c.set(1n, "/a");
    c.set(2n, "/b");
    // Without this touch, /a would be LRU and get evicted.
    c.getId("/a");
    c.set(3n, "/c");
    expect(c.getId("/a")).toBe(1n);
    expect(c.getId("/b")).toBeUndefined();
    expect(c.getId("/c")).toBe(3n);
  });

  it("set with same id + new path drops the old reverse entry", () => {
    const c = new HandleCache({ capacity: 4 });
    c.set(1n, "/old");
    c.set(1n, "/new");
    expect(c.getPath(1n)).toBe("/new");
    expect(c.getId("/old")).toBeUndefined();
    expect(c.getId("/new")).toBe(1n);
  });

  it("set with same path + new id drops the old forward entry", () => {
    const c = new HandleCache({ capacity: 4 });
    c.set(1n, "/x");
    c.set(2n, "/x");
    expect(c.getId("/x")).toBe(2n);
    expect(c.getPath(1n)).toBeUndefined();
    expect(c.getPath(2n)).toBe("/x");
  });

  it("deleteId removes both directions of the binding", () => {
    const c = new HandleCache({ capacity: 4 });
    c.set(1n, "/a");
    expect(c.deleteId(1n)).toBe(true);
    expect(c.getPath(1n)).toBeUndefined();
    expect(c.getId("/a")).toBeUndefined();
    expect(c.deleteId(1n)).toBe(false);
  });

  it("deletePath removes both directions of the binding", () => {
    const c = new HandleCache({ capacity: 4 });
    c.set(1n, "/a");
    expect(c.deletePath("/a")).toBe(true);
    expect(c.getPath(1n)).toBeUndefined();
    expect(c.getId("/a")).toBeUndefined();
    expect(c.deletePath("/a")).toBe(false);
  });

  it("renamePrefix updates the prefixed entries and leaves siblings alone", () => {
    const c = new HandleCache({ capacity: 16 });
    c.set(1n, "/dir");
    c.set(2n, "/dir/a.txt");
    c.set(3n, "/dir/sub/b.txt");
    c.set(4n, "/sibling/c.txt");

    c.renamePrefix("/dir", "/moved");

    expect(c.getId("/dir")).toBeUndefined();
    expect(c.getId("/dir/a.txt")).toBeUndefined();
    expect(c.getId("/dir/sub/b.txt")).toBeUndefined();
    expect(c.getId("/moved")).toBe(1n);
    expect(c.getId("/moved/a.txt")).toBe(2n);
    expect(c.getId("/moved/sub/b.txt")).toBe(3n);
    expect(c.getId("/sibling/c.txt")).toBe(4n);
  });

  it("renamePrefix with identical args is a no-op", () => {
    const c = new HandleCache({ capacity: 4 });
    c.set(1n, "/a");
    c.renamePrefix("/a", "/a");
    expect(c.getId("/a")).toBe(1n);
    expect(c.size).toBe(1);
  });

  it("renamePrefix does not match a path that only shares a substring prefix", () => {
    const c = new HandleCache({ capacity: 4 });
    c.set(1n, "/dir");
    c.set(2n, "/director/note.txt");
    c.renamePrefix("/dir", "/moved");
    expect(c.getId("/moved")).toBe(1n);
    // "/director/..." was NOT under "/dir/" so it must stay.
    expect(c.getId("/director/note.txt")).toBe(2n);
  });

  it("clear() empties the cache and resets stats", () => {
    const c = new HandleCache({ capacity: 4 });
    c.set(1n, "/a");
    c.getPath(1n);
    c.getPath(99n);
    c.clear();
    expect(c.size).toBe(0);
    expect(c.stats()).toEqual({ size: 0, capacity: 4, hits: 0, misses: 0 });
  });

  it("stats reports hit/miss counts and current size", () => {
    const c = new HandleCache({ capacity: 4 });
    c.set(1n, "/a");
    c.set(2n, "/b");
    c.getPath(1n);
    c.getPath(2n);
    c.getPath(99n);
    expect(c.stats()).toEqual({ size: 2, capacity: 4, hits: 2, misses: 1 });
  });
});
