import { describe, expect, it } from "vitest";
import { XdrReader } from "../xdr/reader.ts";
import { XdrWriter } from "../xdr/writer.ts";
import {
  ACCEPT_GARBAGE_ARGS,
  ACCEPT_PROC_UNAVAIL,
  ACCEPT_PROG_UNAVAIL,
  ACCEPT_SUCCESS,
  AUTH_NONE,
  AUTH_SYS,
  MSG_ACCEPTED,
  MSG_DENIED,
  MSG_REPLY,
  REJECT_RPC_MISMATCH,
  RPC_VERSION,
  parseRpcCall,
  readAuthSys,
  writeGarbageArgsReply,
  writeOpaqueAuth,
  writeProcUnavailReply,
  writeProgUnavailReply,
  writeRpcMismatchReply,
  writeSuccessReplyHeader,
} from "./types.ts";
import { RecordAssembler, frameRecord } from "./wire.ts";

const NFS_PROGRAM = 100003;
const NFS_VERSION = 3;
const NFSPROC3_NULL = 0;

describe("RecordAssembler — record marking", () => {
  it("emits one complete record when last-fragment bit set", () => {
    const payload = new Uint8Array([1, 2, 3, 4, 5]);
    const framed = frameRecord(payload);

    const a = new RecordAssembler();
    const records = a.feed(framed);
    expect(records.length).toBe(1);
    expect(Array.from(records[0]!)).toEqual([1, 2, 3, 4, 5]);
  });

  it("handles header split across feeds", () => {
    const payload = new Uint8Array([10, 20, 30]);
    const framed = frameRecord(payload);

    const a = new RecordAssembler();
    expect(a.feed(framed.subarray(0, 3))).toEqual([]);
    const records = a.feed(framed.subarray(3));
    expect(records.length).toBe(1);
    expect(Array.from(records[0]!)).toEqual([10, 20, 30]);
  });

  it("handles payload split across feeds", () => {
    const payload = new Uint8Array(100).map((_, i) => i);
    const framed = frameRecord(payload);

    const a = new RecordAssembler();
    expect(a.feed(framed.subarray(0, 4))).toEqual([]);
    expect(a.feed(framed.subarray(4, 50))).toEqual([]);
    const records = a.feed(framed.subarray(50));
    expect(records.length).toBe(1);
    expect(Array.from(records[0]!)).toEqual(Array.from(payload));
  });

  it("assembles multi-fragment records", () => {
    const part1 = new Uint8Array([1, 2, 3, 4]);
    const part2 = new Uint8Array([5, 6, 7, 8]);

    // First fragment, NOT last
    const frag1 = new Uint8Array(4 + part1.length);
    new DataView(frag1.buffer).setUint32(0, part1.length, false);
    frag1.set(part1, 4);

    // Second fragment, last
    const frag2 = new Uint8Array(4 + part2.length);
    new DataView(frag2.buffer).setUint32(0, (0x80000000 | part2.length) >>> 0, false);
    frag2.set(part2, 4);

    const a = new RecordAssembler();
    expect(a.feed(frag1)).toEqual([]);
    const records = a.feed(frag2);
    expect(records.length).toBe(1);
    expect(Array.from(records[0]!)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it("emits multiple records from one feed call", () => {
    const r1 = frameRecord(new Uint8Array([1, 2]));
    const r2 = frameRecord(new Uint8Array([3, 4, 5]));
    const r3 = frameRecord(new Uint8Array([6]));

    const merged = new Uint8Array(r1.length + r2.length + r3.length);
    merged.set(r1, 0);
    merged.set(r2, r1.length);
    merged.set(r3, r1.length + r2.length);

    const a = new RecordAssembler();
    const records = a.feed(merged);
    expect(records.length).toBe(3);
    expect(Array.from(records[0]!)).toEqual([1, 2]);
    expect(Array.from(records[1]!)).toEqual([3, 4, 5]);
    expect(Array.from(records[2]!)).toEqual([6]);
  });

  it("reset clears state on socket close", () => {
    const a = new RecordAssembler();
    a.feed(new Uint8Array([0, 0, 0, 5, 1, 2]));
    a.reset();
    // After reset, fresh framed record should still parse
    const framed = frameRecord(new Uint8Array([99]));
    const records = a.feed(framed);
    expect(records.length).toBe(1);
    expect(Array.from(records[0]!)).toEqual([99]);
  });

  it("frameRecord sets last-fragment bit and exact length", () => {
    const payload = new Uint8Array([0xab, 0xcd]);
    const framed = frameRecord(payload);
    const header = new DataView(framed.buffer).getUint32(0, false);
    expect(header >>> 31).toBe(1);
    expect(header & 0x7fffffff).toBe(2);
    expect(framed.length).toBe(6);
  });
});

describe("parseRpcCall", () => {
  it("extracts xid, program, version, procedure, credentials, verifier", () => {
    const w = new XdrWriter();
    w.writeUint32(0xdeadbeef); // xid
    w.writeUint32(0); // CALL
    w.writeUint32(RPC_VERSION);
    w.writeUint32(NFS_PROGRAM);
    w.writeUint32(NFS_VERSION);
    w.writeUint32(NFSPROC3_NULL);
    writeOpaqueAuth(w, { flavor: AUTH_NONE, body: new Uint8Array(0) });
    writeOpaqueAuth(w, { flavor: AUTH_NONE, body: new Uint8Array(0) });

    const call = parseRpcCall(new XdrReader(w.toBytes()));
    expect(call.xid).toBe(0xdeadbeef);
    expect(call.body.rpcVersion).toBe(2);
    expect(call.body.program).toBe(NFS_PROGRAM);
    expect(call.body.version).toBe(NFS_VERSION);
    expect(call.body.procedure).toBe(NFSPROC3_NULL);
    expect(call.body.credentials.flavor).toBe(AUTH_NONE);
    expect(call.body.verifier.flavor).toBe(AUTH_NONE);
  });

  it("throws on REPLY message type", () => {
    const w = new XdrWriter();
    w.writeUint32(1);
    w.writeUint32(MSG_REPLY);
    expect(() => parseRpcCall(new XdrReader(w.toBytes()))).toThrow();
  });

  it("parses AUTH_SYS credentials body", () => {
    const inner = new XdrWriter();
    inner.writeUint32(0x12345678); // stamp
    inner.writeString("client.example.com");
    inner.writeUint32(1000); // uid
    inner.writeUint32(1000); // gid
    inner.writeUint32Array([1000, 4, 24, 27]);

    const auth = readAuthSys(inner.toBytes());
    expect(auth.stamp).toBe(0x12345678);
    expect(auth.machineName).toBe("client.example.com");
    expect(auth.uid).toBe(1000);
    expect(auth.gid).toBe(1000);
    expect(auth.gids).toEqual([1000, 4, 24, 27]);
  });
});

describe("reply encoders — byte structure", () => {
  it("writeSuccessReplyHeader writes ACCEPTED/SUCCESS", () => {
    const w = new XdrWriter();
    writeSuccessReplyHeader(w, 42);

    const r = new XdrReader(w.toBytes());
    expect(r.readUint32()).toBe(42); // xid
    expect(r.readUint32()).toBe(MSG_REPLY);
    expect(r.readUint32()).toBe(MSG_ACCEPTED);
    expect(r.readUint32()).toBe(AUTH_NONE); // verifier flavor
    expect(r.readUint32()).toBe(0); // verifier body length
    expect(r.readUint32()).toBe(ACCEPT_SUCCESS);
  });

  it("writeProgUnavailReply", () => {
    const w = new XdrWriter();
    writeProgUnavailReply(w, 7);
    const r = new XdrReader(w.toBytes());
    expect(r.readUint32()).toBe(7);
    expect(r.readUint32()).toBe(MSG_REPLY);
    expect(r.readUint32()).toBe(MSG_ACCEPTED);
    r.readUint32();
    r.readUint32(); // verifier
    expect(r.readUint32()).toBe(ACCEPT_PROG_UNAVAIL);
  });

  it("writeProcUnavailReply", () => {
    const w = new XdrWriter();
    writeProcUnavailReply(w, 7);
    const r = new XdrReader(w.toBytes());
    r.readUint32();
    r.readUint32();
    r.readUint32();
    r.readUint32();
    r.readUint32();
    expect(r.readUint32()).toBe(ACCEPT_PROC_UNAVAIL);
  });

  it("writeGarbageArgsReply", () => {
    const w = new XdrWriter();
    writeGarbageArgsReply(w, 99);
    const r = new XdrReader(w.toBytes());
    expect(r.readUint32()).toBe(99);
    r.readUint32();
    r.readUint32();
    r.readUint32();
    r.readUint32();
    expect(r.readUint32()).toBe(ACCEPT_GARBAGE_ARGS);
  });

  it("writeRpcMismatchReply rejects with low/high range", () => {
    const w = new XdrWriter();
    writeRpcMismatchReply(w, 12, 2, 2);
    const r = new XdrReader(w.toBytes());
    expect(r.readUint32()).toBe(12);
    expect(r.readUint32()).toBe(MSG_REPLY);
    expect(r.readUint32()).toBe(MSG_DENIED);
    expect(r.readUint32()).toBe(REJECT_RPC_MISMATCH);
    expect(r.readUint32()).toBe(2);
    expect(r.readUint32()).toBe(2);
  });

  it("AUTH_SYS flavor constant is 1", () => {
    expect(AUTH_SYS).toBe(1);
  });
});
