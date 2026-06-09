import { describe, expect, it } from "vitest";
import { XdrError, XdrReader } from "./reader.ts";
import { XdrWriter } from "./writer.ts";

const roundTrip = (write: (w: XdrWriter) => void, read: (r: XdrReader) => unknown): unknown => {
  const w = new XdrWriter();
  write(w);
  const r = new XdrReader(w.toBytes());
  return read(r);
};

describe("XdrWriter / XdrReader — primitives", () => {
  it("uint32 boundaries", () => {
    for (const v of [0, 1, 2 ** 31 - 1, 2 ** 31, 2 ** 32 - 1]) {
      expect(
        roundTrip(
          (w) => w.writeUint32(v),
          (r) => r.readUint32(),
        ),
      ).toBe(v);
    }
  });

  it("int32 boundaries", () => {
    for (const v of [-(2 ** 31), -1, 0, 1, 2 ** 31 - 1]) {
      expect(
        roundTrip(
          (w) => w.writeInt32(v),
          (r) => r.readInt32(),
        ),
      ).toBe(v);
    }
  });

  it("uint64 boundaries", () => {
    for (const v of [0n, 1n, (1n << 63n) - 1n, 1n << 63n, (1n << 64n) - 1n]) {
      expect(
        roundTrip(
          (w) => w.writeUint64(v),
          (r) => r.readUint64(),
        ),
      ).toBe(v);
    }
  });

  it("int64 boundaries", () => {
    for (const v of [-(1n << 63n), -1n, 0n, 1n, (1n << 63n) - 1n]) {
      expect(
        roundTrip(
          (w) => w.writeInt64(v),
          (r) => r.readInt64(),
        ),
      ).toBe(v);
    }
  });

  it("bool only accepts 0 and 1", () => {
    expect(
      roundTrip(
        (w) => w.writeBool(true),
        (r) => r.readBool(),
      ),
    ).toBe(true);
    expect(
      roundTrip(
        (w) => w.writeBool(false),
        (r) => r.readBool(),
      ),
    ).toBe(false);

    const bad = new XdrWriter();
    bad.writeUint32(2);
    expect(() => new XdrReader(bad.toBytes()).readBool()).toThrow(XdrError);
  });
});

describe("XdrWriter / XdrReader — opaque", () => {
  it("fixed opaque pads to 4-byte boundary", () => {
    for (const len of [0, 1, 2, 3, 4, 5, 7, 8, 9, 1023, 4096]) {
      const data = new Uint8Array(len);
      for (let i = 0; i < len; i++) data[i] = i % 256;

      const w = new XdrWriter();
      w.writeFixedOpaque(data);

      // Must be padded to 4-byte boundary
      expect(w.length % 4).toBe(0);

      const r = new XdrReader(w.toBytes());
      const got = r.readFixedOpaque(len);
      expect(Array.from(got)).toEqual(Array.from(data));
      expect(r.position % 4).toBe(0);
    }
  });

  it("variable opaque has length prefix and padding", () => {
    for (const len of [0, 1, 3, 4, 5, 1023, 1048576]) {
      const data = new Uint8Array(len);
      for (let i = 0; i < len; i++) data[i] = (i * 7 + 3) % 256;

      const result = roundTrip(
        (w) => w.writeVarOpaque(data),
        (r) => r.readVarOpaque(),
      ) as Uint8Array;

      expect(result.length).toBe(len);
      expect(Array.from(result)).toEqual(Array.from(data));
    }
  });

  it("strings round-trip with UTF-8 and NFS filename edges", () => {
    for (const s of [
      "",
      "a",
      ".",
      "..",
      "hello.txt",
      "a".repeat(255),
      "café 中文 🚀",
      "with\nnewline\ttab",
    ]) {
      expect(
        roundTrip(
          (w) => w.writeString(s),
          (r) => r.readString(),
        ),
      ).toBe(s);
    }
  });

  it("raw bytes have no length prefix and no padding", () => {
    const data = new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0x42]);
    const w = new XdrWriter();
    w.writeRawBytes(data);
    expect(w.length).toBe(5);

    const r = new XdrReader(w.toBytes());
    const got = r.readRawBytes(5);
    expect(Array.from(got)).toEqual(Array.from(data));
  });

  it("uint32 array round-trips", () => {
    const arr = [0, 1, 17, 255, 256, 65535, 0xffff_ffff];
    const got = roundTrip(
      (w) => w.writeUint32Array(arr),
      (r) => r.readUint32Array(),
    ) as number[];
    expect(got).toEqual(arr);
  });
});

describe("XdrReader — bounds checking", () => {
  it("throws on read past end", () => {
    const r = new XdrReader(new Uint8Array(2));
    expect(() => r.readUint32()).toThrow(XdrError);
  });

  it("throws when var-opaque length exceeds remaining", () => {
    const w = new XdrWriter();
    w.writeUint32(1024);
    w.writeRawBytes(new Uint8Array(4));
    expect(() => new XdrReader(w.toBytes()).readVarOpaque()).toThrow(XdrError);
  });

  it("throws when var-opaque exceeds maxLength guard", () => {
    const w = new XdrWriter();
    w.writeUint32(100);
    w.writeRawBytes(new Uint8Array(100));
    expect(() => new XdrReader(w.toBytes()).readVarOpaque(50)).toThrow(XdrError);
  });

  it("reports remaining and position", () => {
    const r = new XdrReader(new Uint8Array(16));
    expect(r.remaining).toBe(16);
    expect(r.position).toBe(0);
    r.readUint32();
    expect(r.remaining).toBe(12);
    expect(r.position).toBe(4);
    r.skip(4);
    expect(r.position).toBe(8);
  });
});

describe("XdrWriter — buffer growth", () => {
  it("doubles capacity when needed", () => {
    const w = new XdrWriter(8);
    for (let i = 0; i < 1000; i++) w.writeUint32(i);
    expect(w.length).toBe(4000);

    const r = new XdrReader(w.toBytes());
    for (let i = 0; i < 1000; i++) expect(r.readUint32()).toBe(i);
  });

  it("toBytes returns a zero-copy view", () => {
    const w = new XdrWriter();
    w.writeUint32(42);
    const view = w.toBytes();
    expect(view.length).toBe(4);
    // Mutating the writer's buffer would also mutate the view
    expect(view.byteOffset).toBe(0);
  });

  it("toBytesCopy returns an owned copy", () => {
    const w = new XdrWriter();
    w.writeUint32(42);
    const a = w.toBytesCopy();
    const b = w.toBytesCopy();
    a[0] = 0xff;
    expect(b[0]).not.toBe(0xff);
  });
});

describe("XdrReader — NFS handle and filename policy (A8)", () => {
  // The XDR layer is intentionally policy-free. Handle-size and filename
  // content rules are enforced at the handler layer via readVarOpaque(max)
  // and validateFilename() — document that contract here.

  it("readVarOpaque(64) rejects a 65-byte handle-shaped payload", () => {
    const w = new XdrWriter();
    w.writeVarOpaque(new Uint8Array(65));
    expect(() => new XdrReader(w.toBytes()).readVarOpaque(64)).toThrow(XdrError);
  });

  it("readVarOpaque(64) accepts up to 64 bytes exactly", () => {
    const w = new XdrWriter();
    w.writeVarOpaque(new Uint8Array(64));
    expect(() => new XdrReader(w.toBytes()).readVarOpaque(64)).not.toThrow();
  });

  it("NUL and other control bytes round-trip through strings (handlers reject)", () => {
    // The XDR layer does not filter the payload — the NFS filename validator
    // is responsible for rejecting NUL/slash bytes. Confirm the round-trip is
    // byte-faithful so a higher layer can inspect and reject.
    const w = new XdrWriter();
    w.writeString("a\u0000b");
    const s = new XdrReader(w.toBytes()).readString();
    expect(s).toBe("a\u0000b");
    expect(s.includes("\u0000")).toBe(true);
  });
});

describe("XdrReader / XdrWriter — random round-trip property", () => {
  it("1k random sequences round-trip exactly", () => {
    let seed = 0x12345678;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed;
    };

    for (let trial = 0; trial < 1000; trial++) {
      const ops: Array<["u32", number] | ["u64", bigint] | ["var", Uint8Array] | ["str", string]> =
        [];
      const opCount = rand() % 16;

      for (let i = 0; i < opCount; i++) {
        const kind = rand() % 4;
        if (kind === 0) {
          ops.push(["u32", rand()]);
        } else if (kind === 1) {
          ops.push(["u64", (BigInt(rand()) << 32n) | BigInt(rand())]);
        } else if (kind === 2) {
          const len = rand() % 32;
          const buf = new Uint8Array(len);
          for (let j = 0; j < len; j++) buf[j] = rand() & 0xff;
          ops.push(["var", buf]);
        } else {
          const len = rand() % 16;
          let s = "";
          for (let j = 0; j < len; j++) s += String.fromCharCode(0x61 + (rand() % 26));
          ops.push(["str", s]);
        }
      }

      const w = new XdrWriter();
      for (const op of ops) {
        if (op[0] === "u32") w.writeUint32(op[1]);
        else if (op[0] === "u64") w.writeUint64(op[1]);
        else if (op[0] === "var") w.writeVarOpaque(op[1]);
        else w.writeString(op[1]);
      }

      const r = new XdrReader(w.toBytes());
      for (const op of ops) {
        if (op[0] === "u32") expect(r.readUint32()).toBe(op[1] >>> 0);
        else if (op[0] === "u64") expect(r.readUint64()).toBe(op[1] & ((1n << 64n) - 1n));
        else if (op[0] === "var") expect(Array.from(r.readVarOpaque())).toEqual(Array.from(op[1]));
        else expect(r.readString()).toBe(op[1]);
      }
      expect(r.remaining).toBe(0);
    }
  });
});
