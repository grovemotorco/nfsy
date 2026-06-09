import * as net from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { MOUNT_PROGRAM, MOUNT_VERSION, MOUNTPROC3_DUMP, MOUNTPROC3_NULL } from "./mount/types.ts";
import {
  NFS3_OK,
  NFS3ERR_NOENT,
  NFS3ERR_STALE,
  NFS_PROGRAM,
  NFS_VERSION,
  NFSPROC3_GETATTR,
  NFSPROC3_LOOKUP,
  NFSPROC3_NULL,
  NFSPROC3_REMOVE,
} from "./nfs/types.ts";
import { MemoryProvider } from "./provider/memory-provider.ts";
import {
  AUTH_BADCRED,
  AUTH_NONE,
  AUTH_SYS,
  AUTH_TOOWEAK,
  ACCEPT_GARBAGE_ARGS,
  ACCEPT_PROG_MISMATCH,
  ACCEPT_PROG_UNAVAIL,
  ACCEPT_SUCCESS,
  MSG_ACCEPTED,
  MSG_DENIED,
  MSG_REPLY,
  REJECT_AUTH_ERROR,
  RPC_VERSION,
} from "./rpc/types.ts";
import { frameRecord, RecordAssembler } from "./rpc/wire.ts";
import { NfsServer } from "./server.ts";
import { XdrReader } from "./xdr/reader.ts";
import { XdrWriter } from "./xdr/writer.ts";
import { makeFileHandleCodec } from "./file-handle.ts";

let server: NfsServer;
let provider: MemoryProvider;
let socket: net.Socket | null = null;

beforeEach(async () => {
  provider = new MemoryProvider({ initial: { "a.txt": "hi" } });
  server = new NfsServer(provider, { port: 0 });
  await server.start();
});

afterEach(async () => {
  socket?.destroy();
  socket = null;
  await server.stop();
});

interface ParsedReply {
  xid: number;
  msgType: number;
  replyStatus: number;
  acceptStatus: number;
}

function buildCall(
  opts: {
    xid: number;
    program: number;
    version: number;
    procedure: number;
    credentials?: { flavor: number; body: Uint8Array };
    verifier?: { flavor: number; body: Uint8Array };
  },
  body?: (w: XdrWriter) => void,
): Uint8Array {
  const w = new XdrWriter();
  w.writeUint32(opts.xid);
  w.writeUint32(0); // CALL
  w.writeUint32(RPC_VERSION);
  w.writeUint32(opts.program);
  w.writeUint32(opts.version);
  w.writeUint32(opts.procedure);
  // Default to AUTH_SYS. AUTH_NONE is only permitted on NULL procs by the
  // server auth policy; callers that want to exercise that path must pass
  // credentials explicitly.
  const credentials = opts.credentials ?? { flavor: AUTH_SYS, body: buildAuthSys(1) };
  w.writeUint32(credentials.flavor);
  w.writeVarOpaque(credentials.body);
  const verifier = opts.verifier ?? { flavor: AUTH_NONE, body: new Uint8Array(0) };
  w.writeUint32(verifier.flavor);
  w.writeVarOpaque(verifier.body);
  body?.(w);
  return w.toBytes();
}

function encodeHandle(fileId: bigint): Uint8Array {
  return makeFileHandleCodec(provider.serverId).encode(fileId);
}

function buildAuthSys(stamp: number, uid = 501, gid = 20): Uint8Array {
  const w = new XdrWriter();
  w.writeUint32(stamp);
  w.writeString("test.local");
  w.writeUint32(uid);
  w.writeUint32(gid);
  w.writeUint32Array([gid]);
  return w.toBytes();
}

function parseReplyHeader(record: Uint8Array): ParsedReply {
  const r = new XdrReader(record);
  const xid = r.readUint32();
  const msgType = r.readUint32();
  const replyStatus = r.readUint32();
  // Skip verifier (flavor + body)
  r.readUint32();
  r.readVarOpaque(400);
  const acceptStatus = r.readUint32();
  return { xid, msgType, replyStatus, acceptStatus };
}

function sendOne(record: Uint8Array): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const addr = server.address();
    const sock = net.createConnection({ host: addr.host, port: addr.port });
    socket = sock;
    const assembler = new RecordAssembler();
    sock.once("error", reject);
    sock.on("data", (chunk: Buffer) => {
      const records = assembler.feed(new Uint8Array(chunk));
      if (records[0]) {
        resolve(records[0]);
        sock.end();
      }
    });
    sock.on("connect", () => {
      sock.write(frameRecord(record));
    });
  });
}

interface Conn {
  send(record: Uint8Array): Promise<Uint8Array>;
  close(): void;
}

async function openConnection(): Promise<Conn> {
  const addr = server.address();
  const sock = net.createConnection({ host: addr.host, port: addr.port });
  socket = sock;
  const assembler = new RecordAssembler();
  const queue: Uint8Array[] = [];
  const waiters: Array<(v: Uint8Array) => void> = [];
  sock.on("data", (chunk: Buffer) => {
    for (const rec of assembler.feed(new Uint8Array(chunk))) {
      const waiter = waiters.shift();
      if (waiter) waiter(rec);
      else queue.push(rec);
    }
  });
  await new Promise<void>((resolve) => sock.once("connect", () => resolve()));
  return {
    send(record) {
      return new Promise<Uint8Array>((resolve) => {
        const ready = queue.shift();
        if (ready) resolve(ready);
        else waiters.push(resolve);
        sock.write(frameRecord(record));
      });
    },
    close() {
      sock.end();
    },
  };
}

describe("NfsServer skeleton", () => {
  it("binds to an ephemeral port", () => {
    const addr = server.address();
    expect(addr.host).toBe("127.0.0.1");
    expect(addr.port).toBeGreaterThan(0);
  });

  it("failed start() clears #server so a retry can proceed", async () => {
    // Occupy the port the second server would target.
    const held = net.createServer();
    await new Promise<void>((resolve, reject) => {
      held.once("error", reject);
      held.listen(0, "127.0.0.1", () => resolve());
    });
    const occupied = (held.address() as net.AddressInfo).port;

    const blocked = new NfsServer(new MemoryProvider(), { port: occupied });
    await expect(blocked.start()).rejects.toThrow();

    // Release the port and confirm a subsequent start() succeeds — before the
    // cleanup fix it would hit the "already started" guard.
    await new Promise<void>((resolve) => held.close(() => resolve()));
    const addr = await blocked.start();
    expect(addr.port).toBeGreaterThan(0);
    await blocked.stop();
  });

  it("answers MOUNTPROC3_NULL with ACCEPTED/SUCCESS", async () => {
    const record = await sendOne(
      buildCall({
        xid: 0xdeadbeef,
        program: MOUNT_PROGRAM,
        version: MOUNT_VERSION,
        procedure: MOUNTPROC3_NULL,
      }),
    );
    const reply = parseReplyHeader(record);
    expect(reply.xid).toBe(0xdeadbeef);
    expect(reply.msgType).toBe(MSG_REPLY);
    expect(reply.replyStatus).toBe(MSG_ACCEPTED);
    expect(reply.acceptStatus).toBe(ACCEPT_SUCCESS);
  });

  it("MOUNTPROC3_DUMP returns an empty mountlist3", async () => {
    const record = await sendOne(
      buildCall({
        xid: 0xd09,
        program: MOUNT_PROGRAM,
        version: MOUNT_VERSION,
        procedure: MOUNTPROC3_DUMP,
      }),
    );
    const r = new XdrReader(record);
    r.readUint32(); // xid
    r.readUint32(); // msgType
    r.readUint32(); // replyStatus
    r.readUint32(); // verifier flavor
    r.readVarOpaque(400); // verifier body
    expect(r.readUint32()).toBe(ACCEPT_SUCCESS);
    // mountlist3 body: an empty linked list terminates with bool=false.
    expect(r.readBool()).toBe(false);
  });

  it("answers NFSPROC3_NULL with ACCEPTED/SUCCESS", async () => {
    const record = await sendOne(
      buildCall({
        xid: 0xcafebabe,
        program: NFS_PROGRAM,
        version: NFS_VERSION,
        procedure: NFSPROC3_NULL,
      }),
    );
    const reply = parseReplyHeader(record);
    expect(reply.xid).toBe(0xcafebabe);
    expect(reply.acceptStatus).toBe(ACCEPT_SUCCESS);
  });

  it("returns PROG_MISMATCH for wrong NFS version", async () => {
    const record = await sendOne(
      buildCall({
        xid: 0x4444,
        program: NFS_PROGRAM,
        version: NFS_VERSION + 1,
        procedure: NFSPROC3_NULL,
      }),
    );
    const r = new XdrReader(record);
    expect(parseReplyHeader(record).acceptStatus).toBe(ACCEPT_PROG_MISMATCH);
    r.readUint32(); // xid
    r.readUint32(); // msgType
    r.readUint32(); // replyStatus
    r.readUint32(); // verifier flavor
    r.readVarOpaque(400); // verifier body
    expect(r.readUint32()).toBe(ACCEPT_PROG_MISMATCH);
    expect(r.readUint32()).toBe(NFS_VERSION);
    expect(r.readUint32()).toBe(NFS_VERSION);
  });

  it("returns PROG_MISMATCH for wrong MOUNT version", async () => {
    const record = await sendOne(
      buildCall({
        xid: 0x5555,
        program: MOUNT_PROGRAM,
        version: MOUNT_VERSION + 1,
        procedure: MOUNTPROC3_NULL,
      }),
    );
    const r = new XdrReader(record);
    expect(parseReplyHeader(record).acceptStatus).toBe(ACCEPT_PROG_MISMATCH);
    r.readUint32(); // xid
    r.readUint32(); // msgType
    r.readUint32(); // replyStatus
    r.readUint32(); // verifier flavor
    r.readVarOpaque(400); // verifier body
    expect(r.readUint32()).toBe(ACCEPT_PROG_MISMATCH);
    expect(r.readUint32()).toBe(MOUNT_VERSION);
    expect(r.readUint32()).toBe(MOUNT_VERSION);
  });

  it("rejects non-NULL calls that arrive with AUTH_NONE", async () => {
    const record = await sendOne(
      buildCall({
        xid: 0xa077,
        program: NFS_PROGRAM,
        version: NFS_VERSION,
        procedure: NFSPROC3_GETATTR,
        credentials: { flavor: AUTH_NONE, body: new Uint8Array(0) },
      }),
    );
    const r = new XdrReader(record);
    expect(r.readUint32()).toBe(0xa077);
    expect(r.readUint32()).toBe(MSG_REPLY);
    expect(r.readUint32()).toBe(MSG_DENIED);
    expect(r.readUint32()).toBe(REJECT_AUTH_ERROR);
    expect(r.readUint32()).toBe(AUTH_TOOWEAK);
  });

  it("rejects AUTH_SYS calls whose credential body is malformed", async () => {
    // Flavor=AUTH_SYS but a body too short to decode the full struct — must
    // be rejected as AUTH_BADCRED rather than slipping through on flavor.
    const record = await sendOne(
      buildCall({
        xid: 0xbad5,
        program: NFS_PROGRAM,
        version: NFS_VERSION,
        procedure: NFSPROC3_GETATTR,
        credentials: { flavor: AUTH_SYS, body: new Uint8Array([0, 0, 0, 1]) },
      }),
    );
    const r = new XdrReader(record);
    expect(r.readUint32()).toBe(0xbad5);
    expect(r.readUint32()).toBe(MSG_REPLY);
    expect(r.readUint32()).toBe(MSG_DENIED);
    expect(r.readUint32()).toBe(REJECT_AUTH_ERROR);
    expect(r.readUint32()).toBe(AUTH_BADCRED);
  });

  it("rejects NULL calls with malformed AUTH_SYS (NULL carve-out does not bypass body validation)", async () => {
    // NULL is a permissive ping, but a flavor=AUTH_SYS body that doesn't
    // decode is still AUTH_BADCRED — the carve-out is for flavor choice,
    // not for accepting garbage credentials.
    const record = await sendOne(
      buildCall({
        xid: 0xbad6,
        program: NFS_PROGRAM,
        version: NFS_VERSION,
        procedure: NFSPROC3_NULL,
        credentials: { flavor: AUTH_SYS, body: new Uint8Array([0, 0, 0, 1]) },
      }),
    );
    const r = new XdrReader(record);
    expect(r.readUint32()).toBe(0xbad6);
    expect(r.readUint32()).toBe(MSG_REPLY);
    expect(r.readUint32()).toBe(MSG_DENIED);
    expect(r.readUint32()).toBe(REJECT_AUTH_ERROR);
    expect(r.readUint32()).toBe(AUTH_BADCRED);
  });

  it("accepts MOUNTPROC3_NULL with AUTH_NONE (NULL carve-out)", async () => {
    const record = await sendOne(
      buildCall({
        xid: 0xa078,
        program: MOUNT_PROGRAM,
        version: MOUNT_VERSION,
        procedure: MOUNTPROC3_NULL,
        credentials: { flavor: AUTH_NONE, body: new Uint8Array(0) },
      }),
    );
    const reply = parseReplyHeader(record);
    expect(reply.acceptStatus).toBe(ACCEPT_SUCCESS);
  });

  it("MNT3 advertises only AUTH_SYS", async () => {
    // Wire-level check: MOUNTPROC3_MNT on the export should return a flavor
    // list containing AUTH_SYS only (no AUTH_NONE).
    const record = await sendOne(
      buildCall(
        {
          xid: 0xa079,
          program: MOUNT_PROGRAM,
          version: MOUNT_VERSION,
          procedure: 1, // MOUNTPROC3_MNT
        },
        (w) => w.writeString("/"),
      ),
    );
    const r = readPastReplyHeader(record);
    expect(r.readUint32()).toBe(0); // MNT3_OK
    r.readVarOpaque(64); // fhandle3
    const flavors = r.readUint32Array();
    expect(flavors).toEqual([AUTH_SYS]);
  });

  it("replies PROG_UNAVAIL for unknown programs", async () => {
    const record = await sendOne(
      buildCall({
        xid: 1,
        program: 999_999, // not NFS or MOUNT
        version: 1,
        procedure: 0,
      }),
    );
    const reply = parseReplyHeader(record);
    expect(reply.acceptStatus).toBe(ACCEPT_PROG_UNAVAIL);
  });

  it("retransmits of a REMOVE xid replay the cached reply (DRC)", async () => {
    const conn = await openConnection();
    try {
      const rootFh = encodeHandle(provider.rootId());
      const buildRemove = (xid: number): Uint8Array =>
        buildCall(
          {
            xid,
            program: NFS_PROGRAM,
            version: NFS_VERSION,
            procedure: NFSPROC3_REMOVE,
          },
          (w) => {
            w.writeVarOpaque(rootFh);
            w.writeString("a.txt");
          },
        );

      const first = await conn.send(buildRemove(0xabc123));
      const firstStatus = readPastReplyHeader(first).readUint32();
      expect(firstStatus).toBe(NFS3_OK);
      expect(await provider.lookup(provider.rootId(), "a.txt")).toBeNull();

      // Retransmit the exact same xid. Without a DRC the handler would
      // re-run and return NOENT now that the file is gone; with the DRC
      // we should get the original OK reply back.
      const retry = await conn.send(buildRemove(0xabc123));
      const retryStatus = readPastReplyHeader(retry).readUint32();
      expect(retryStatus).toBe(NFS3_OK);

      // A genuinely new xid (different request, same name) exercises the
      // handler again and yields NOENT, proving the DRC is xid-scoped.
      const fresh = await conn.send(buildRemove(0xabc124));
      const freshStatus = readPastReplyHeader(fresh).readUint32();
      expect(freshStatus).toBe(NFS3ERR_NOENT);
    } finally {
      conn.close();
    }
  });

  it("retransmits on a new TCP connection replay the cached mutating reply", async () => {
    const credentials = { flavor: AUTH_SYS, body: buildAuthSys(1) };
    const rootFh = encodeHandle(provider.rootId());
    const request = buildCall(
      {
        xid: 0xabc321,
        program: NFS_PROGRAM,
        version: NFS_VERSION,
        procedure: NFSPROC3_REMOVE,
        credentials,
      },
      (w) => {
        w.writeVarOpaque(rootFh);
        w.writeString("a.txt");
      },
    );

    const first = await sendOne(request);
    expect(readPastReplyHeader(first).readUint32()).toBe(NFS3_OK);
    expect(await provider.lookup(provider.rootId(), "a.txt")).toBeNull();

    const retry = await sendOne(request);
    expect(readPastReplyHeader(retry).readUint32()).toBe(NFS3_OK);
  });

  it("different authenticated clients do not collide in the server-global DRC", async () => {
    const rootFh = encodeHandle(provider.rootId());
    const buildRemove = (stamp: number): Uint8Array =>
      buildCall(
        {
          xid: 0xabc322,
          program: NFS_PROGRAM,
          version: NFS_VERSION,
          procedure: NFSPROC3_REMOVE,
          credentials: { flavor: AUTH_SYS, body: buildAuthSys(stamp) },
        },
        (w) => {
          w.writeVarOpaque(rootFh);
          w.writeString("a.txt");
        },
      );

    const first = await sendOne(buildRemove(1));
    expect(readPastReplyHeader(first).readUint32()).toBe(NFS3_OK);
    expect(await provider.lookup(provider.rootId(), "a.txt")).toBeNull();

    const second = await sendOne(buildRemove(2));
    expect(readPastReplyHeader(second).readUint32()).toBe(NFS3ERR_NOENT);
  });

  it("same xid with different encoded args does not collide in the DRC", async () => {
    await provider.create(provider.rootId(), "b.txt", {
      mode: "unchecked",
      attrs: {},
    });
    const conn = await openConnection();
    try {
      const rootFh = encodeHandle(provider.rootId());
      const buildRemove = (name: string): Uint8Array =>
        buildCall(
          {
            xid: 0x5150,
            program: NFS_PROGRAM,
            version: NFS_VERSION,
            procedure: NFSPROC3_REMOVE,
          },
          (w) => {
            w.writeVarOpaque(rootFh);
            w.writeString(name);
          },
        );

      const first = await conn.send(buildRemove("a.txt"));
      expect(readPastReplyHeader(first).readUint32()).toBe(NFS3_OK);
      expect(await provider.lookup(provider.rootId(), "a.txt")).toBeNull();

      const second = await conn.send(buildRemove("b.txt"));
      expect(readPastReplyHeader(second).readUint32()).toBe(NFS3_OK);
      expect(await provider.lookup(provider.rootId(), "b.txt")).toBeNull();
    } finally {
      conn.close();
    }
  });

  it("malformed procedure args surface as RPC GARBAGE_ARGS", async () => {
    const rootFh = encodeHandle(provider.rootId());
    const valid = buildCall(
      {
        xid: 0xdead001,
        program: NFS_PROGRAM,
        version: NFS_VERSION,
        procedure: NFSPROC3_LOOKUP,
      },
      (w) => {
        w.writeVarOpaque(rootFh);
        w.writeString("a.txt");
      },
    );
    const malformed = valid.subarray(0, valid.length - 2);

    const reply = await sendOne(malformed);
    expect(parseReplyHeader(reply).acceptStatus).toBe(ACCEPT_GARBAGE_ARGS);
  });

  it("WRITE count/payload mismatches surface as RPC GARBAGE_ARGS", async () => {
    const fileId = (await provider.lookup(provider.rootId(), "a.txt"))!;
    const fileFh = encodeHandle(fileId);
    const malformed = buildCall(
      {
        xid: 0xdead002,
        program: NFS_PROGRAM,
        version: NFS_VERSION,
        procedure: 7,
      },
      (w) => {
        w.writeVarOpaque(fileFh);
        w.writeUint64(0n);
        w.writeUint32(10);
        w.writeUint32(2);
        w.writeVarOpaque(new Uint8Array([1, 2, 3]));
      },
    );

    const reply = await sendOne(malformed);
    expect(parseReplyHeader(reply).acceptStatus).toBe(ACCEPT_GARBAGE_ARGS);
  });

  it("daemon generation changes invalidate cached mutating replies", async () => {
    const credentials = { flavor: AUTH_SYS, body: buildAuthSys(1) };
    const rootFh = encodeHandle(provider.rootId());
    const request = buildCall(
      {
        xid: 0xdead003,
        program: NFS_PROGRAM,
        version: NFS_VERSION,
        procedure: NFSPROC3_REMOVE,
        credentials,
      },
      (w) => {
        w.writeVarOpaque(rootFh);
        w.writeString("a.txt");
      },
    );

    const first = await sendOne(request);
    expect(readPastReplyHeader(first).readUint32()).toBe(NFS3_OK);

    provider.rotateGeneration();

    const retry = await sendOne(request);
    expect(readPastReplyHeader(retry).readUint32()).toBe(NFS3ERR_STALE);
  });

  it("malformed handles surface BADHANDLE, not STALE", async () => {
    // A handle with wrong magic/checksum must not be conflated with STALE.
    // Build a 20-byte blob that has the right length but wrong magic.
    const bogus = new Uint8Array(20);
    bogus[0] = 0xff; // wrong magic
    const record = await sendOne(
      buildCall(
        {
          xid: 0xbad,
          program: NFS_PROGRAM,
          version: NFS_VERSION,
          procedure: NFSPROC3_GETATTR,
        },
        (w) => w.writeVarOpaque(bogus),
      ),
    );
    const r = readPastReplyHeader(record);
    expect(r.readUint32()).toBe(10001); // NFS3ERR_BADHANDLE
  });

  it("handles minted before rotateGeneration() return STALE afterwards", async () => {
    // Mint a fresh handle for "a.txt" via LOOKUP. The codec used by the
    // server is keyed on provider.serverId at call time, so the handle is
    // tagged with the pre-rotation serverId.
    const lookupRecord = await sendOne(
      buildCall(
        {
          xid: 0xa11ce,
          program: NFS_PROGRAM,
          version: NFS_VERSION,
          procedure: NFSPROC3_LOOKUP,
        },
        (w) => {
          w.writeVarOpaque(encodeHandle(provider.rootId()));
          w.writeString("a.txt");
        },
      ),
    );
    const r = readPastReplyHeader(lookupRecord);
    expect(r.readUint32()).toBe(NFS3_OK);
    const aHandle = r.readVarOpaque(64);
    expect(aHandle.length).toBe(20);

    // Rotate generation — old handles must now resolve as STALE.
    provider.rotateGeneration();

    const afterRecord = await sendOne(
      buildCall(
        {
          xid: 0xb0b,
          program: NFS_PROGRAM,
          version: NFS_VERSION,
          procedure: NFSPROC3_GETATTR,
        },
        (w) => {
          w.writeVarOpaque(aHandle);
        },
      ),
    );
    const r2 = readPastReplyHeader(afterRecord);
    expect(r2.readUint32()).toBe(NFS3ERR_STALE);
  });
});

function readPastReplyHeader(record: Uint8Array): XdrReader {
  const r = new XdrReader(record);
  r.readUint32(); // xid
  r.readUint32(); // msgType
  r.readUint32(); // replyStatus
  r.readUint32(); // verifier flavor
  r.readVarOpaque(400); // verifier body
  r.readUint32(); // acceptStatus
  return r;
}
