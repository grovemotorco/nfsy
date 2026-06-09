/**
 * WriteBuffer tests (E1-E5).
 */

import { describe, expect, it } from "vitest";

import { WriteBuffer } from "./buffer.ts";

const enc = new TextEncoder();

function bytes(s: string): Uint8Array {
  return enc.encode(s);
}

describe("WriteBuffer.materialize", () => {
  it("E1 with no chunks returns the base", () => {
    const buf = new WriteBuffer(1n, { base: bytes("hello") });
    expect(new TextDecoder().decode(buf.materialize())).toBe("hello");
  });

  it("E1b with empty base + no chunks returns 0 bytes", () => {
    const buf = new WriteBuffer(1n);
    expect(buf.materialize().length).toBe(0);
  });

  it("E2 with multiple chunks applies in ascending offset order", () => {
    const buf = new WriteBuffer(1n, { base: bytes("AAAAAAAA") });
    buf.write(4n, bytes("XX")); // overwrite middle
    buf.write(0n, bytes("YY")); // overwrite head
    expect(new TextDecoder().decode(buf.materialize())).toBe("YYAAXXAA");
  });

  it("E2b same-offset overwrite is last-writer-wins", () => {
    const buf = new WriteBuffer(1n, { base: bytes("AAAA") });
    buf.write(1n, bytes("Z"));
    buf.write(1n, bytes("Q"));
    expect(new TextDecoder().decode(buf.materialize())).toBe("AQAA");
  });

  it("E2c partially overlapping chunks merge correctly", () => {
    const buf = new WriteBuffer(1n, { base: bytes("AAAAAAAA") });
    buf.write(2n, bytes("XXXX")); // [2,6) = X
    buf.write(4n, bytes("YYYY")); // [4,8) = Y; overlaps last 2 bytes of XXXX
    expect(new TextDecoder().decode(buf.materialize())).toBe("AAXXYYYY");
  });

  it("E3 gaps past base end zero-fill", () => {
    const buf = new WriteBuffer(1n, { base: bytes("hi") });
    buf.write(5n, bytes("!")); // skip [2,5) -> zeros
    const out = buf.materialize();
    expect(out.length).toBe(6);
    expect(Array.from(out)).toEqual([0x68, 0x69, 0, 0, 0, 0x21]);
  });

  it("E3b gaps between non-contiguous chunks past base zero-fill", () => {
    const buf = new WriteBuffer(1n);
    buf.write(0n, bytes("A"));
    buf.write(3n, bytes("B"));
    expect(Array.from(buf.materialize())).toEqual([0x41, 0, 0, 0x42]);
  });

  it("E4 chunks extending beyond base grow output", () => {
    const buf = new WriteBuffer(1n, { base: bytes("AB") });
    buf.write(1n, bytes("XYZ"));
    expect(new TextDecoder().decode(buf.materialize())).toBe("AXYZ");
  });

  it("write into the middle of base shrinks-not at all and does not lose tail bytes", () => {
    const buf = new WriteBuffer(1n, { base: bytes("hello world") });
    buf.write(6n, bytes("there"));
    expect(new TextDecoder().decode(buf.materialize())).toBe("hello there");
  });

  it("size getter reports the projected merged size without materializing", () => {
    const buf = new WriteBuffer(1n, { base: bytes("AB") });
    expect(buf.size).toBe(2n);
    buf.write(10n, bytes("X"));
    expect(buf.size).toBe(11n);
  });

  it("chunkCount reports the buffered chunk count", () => {
    const buf = new WriteBuffer(1n);
    expect(buf.chunkCount).toBe(0);
    buf.write(0n, bytes("a"));
    buf.write(4n, bytes("b"));
    buf.write(0n, bytes("c")); // overwrite — still 2
    expect(buf.chunkCount).toBe(2);
  });
});

describe("WriteBuffer.dirtyGeneration", () => {
  it("E5 starts at 0 and increments per write", () => {
    const buf = new WriteBuffer(1n);
    expect(buf.dirtyGeneration).toBe(0);
    buf.write(0n, bytes("a"));
    expect(buf.dirtyGeneration).toBe(1);
    buf.write(1n, bytes("b"));
    expect(buf.dirtyGeneration).toBe(2);
  });

  it("truncate also bumps dirtyGeneration", () => {
    const buf = new WriteBuffer(1n, { base: bytes("hello") });
    const g0 = buf.dirtyGeneration;
    buf.truncate(2n);
    expect(buf.dirtyGeneration).toBe(g0 + 1);
  });

  it("clear() bumps dirtyGeneration so concurrent flushes invalidate snapshots", () => {
    const buf = new WriteBuffer(1n);
    buf.write(0n, bytes("a"));
    const g = buf.dirtyGeneration;
    buf.clear();
    expect(buf.dirtyGeneration).toBe(g + 1);
  });

  it("materialize() does NOT bump dirtyGeneration", () => {
    const buf = new WriteBuffer(1n, { base: bytes("hi") });
    buf.write(2n, bytes("!"));
    const g = buf.dirtyGeneration;
    buf.materialize();
    buf.materialize();
    expect(buf.dirtyGeneration).toBe(g);
  });
});

describe("WriteBuffer.truncate", () => {
  it("shrinking truncate clamps base and drops chunks past size", () => {
    const buf = new WriteBuffer(1n, { base: bytes("hello world") });
    buf.write(8n, bytes("XYZ")); // chunk past size=5
    buf.truncate(5n);
    expect(new TextDecoder().decode(buf.materialize())).toBe("hello");
    expect(buf.chunkCount).toBe(0);
  });

  it("shrinking truncate keeps chunks straddling the boundary (best-effort)", () => {
    const buf = new WriteBuffer(1n, { base: bytes("hello world") });
    buf.write(3n, bytes("XX")); // [3,5) — entirely under 5
    buf.write(4n, bytes("YYYY")); // [4,8) — straddles
    buf.truncate(5n);
    // Chunks under or straddling are kept; output is clamped to size=5.
    expect(buf.materialize().length).toBe(5);
  });

  it("growing truncate zero-fills", () => {
    const buf = new WriteBuffer(1n, { base: bytes("AB") });
    buf.truncate(5n);
    expect(Array.from(buf.materialize())).toEqual([0x41, 0x42, 0, 0, 0]);
  });

  it("explicit base override replaces content wholesale", () => {
    const buf = new WriteBuffer(1n, { base: bytes("hello") });
    buf.truncate(3n, bytes("NEW"));
    expect(new TextDecoder().decode(buf.materialize())).toBe("NEW");
  });

  it("rejects negative size", () => {
    const buf = new WriteBuffer(1n);
    expect(() => buf.truncate(-1n)).toThrow();
  });
});

describe("WriteBuffer hardening", () => {
  it("write defensively copies the input chunk", () => {
    const buf = new WriteBuffer(1n);
    const src = bytes("AB");
    buf.write(0n, src);
    src[0] = 0x5a; // mutate caller's buffer
    expect(new TextDecoder().decode(buf.materialize())).toBe("AB");
  });

  it("write rejects negative offset", () => {
    const buf = new WriteBuffer(1n);
    expect(() => buf.write(-1n, bytes("x"))).toThrow();
  });

  it("clear() drops chunks but keeps base", () => {
    const buf = new WriteBuffer(1n, { base: bytes("hi") });
    buf.write(2n, bytes("!"));
    buf.clear();
    expect(buf.chunkCount).toBe(0);
    expect(new TextDecoder().decode(buf.materialize())).toBe("hi");
  });
});
