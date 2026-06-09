import { describe, expect, it } from "vitest";

import { WriteCache } from "./cache.ts";

const enc = new TextEncoder();

function bytes(s: string): Uint8Array {
  return enc.encode(s);
}

describe("WriteCache", () => {
  it("rejects invalid maxFiles values", () => {
    expect(() => new WriteCache({ maxFiles: 0 })).toThrow(RangeError);
    expect(() => new WriteCache({ maxFiles: -1 })).toThrow(RangeError);
    expect(() => new WriteCache({ maxFiles: 1.5 })).toThrow(RangeError);
    expect(() => new WriteCache({ maxFiles: Number.POSITIVE_INFINITY })).toThrow(RangeError);
  });

  it("reports capacity before accepting another distinct file", () => {
    const cache = new WriteCache({ maxFiles: 1 });
    expect(cache.isOverCapacity()).toBe(false);

    cache.buffer(1n, 0n, bytes("a"));

    expect(cache.size).toBe(1);
    expect(cache.isOverCapacity()).toBe(true);
    expect(cache.oldestFileId()).toBe(1n);
  });

  it("touches an existing file when buffering so eviction stays LRU", () => {
    const cache = new WriteCache({ maxFiles: 2 });
    cache.buffer(1n, 0n, bytes("a"));
    cache.buffer(2n, 0n, bytes("b"));

    cache.buffer(1n, 1n, bytes("c"));

    expect(cache.oldestFileId()).toBe(2n);
  });
});
