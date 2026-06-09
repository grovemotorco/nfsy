/**
 * NFSv3 procedure handler tests (the C-suite).
 *
 * Each test feeds a hand-built request through `handleNfs` against a
 * `MemoryProvider`, parses the resulting reply, and asserts both the wire
 * status and the structural fields the spec requires (post_op_attr, wcc_data,
 * file handles, etc.). The handlers see the post-RPC-header reader; we only
 * encode the procedure-args portion.
 */

import { describe, expect, it } from "vitest";

import { type FileHandleCodec, makeFileHandleCodec } from "../file-handle.ts";
import { MemoryProvider } from "../provider/memory-provider.ts";
import { WriteCache } from "../write/cache.ts";
import type { FileSystemProvider } from "../provider/types.ts";
import { ACCEPT_PROC_UNAVAIL, ACCEPT_SUCCESS, MSG_ACCEPTED, MSG_REPLY } from "../rpc/types.ts";
import { XdrError } from "../xdr/reader.ts";
import { XdrReader } from "../xdr/reader.ts";
import { XdrWriter } from "../xdr/writer.ts";
import { handleNfs, type NfsContext } from "./handlers/index.ts";
import {
  ACCESS3_DELETE,
  ACCESS3_EXECUTE,
  ACCESS3_EXTEND,
  ACCESS3_LOOKUP,
  ACCESS3_MODIFY,
  ACCESS3_READ,
  CREATE_EXCLUSIVE,
  CREATE_GUARDED,
  CREATE_UNCHECKED,
  NF3DIR,
  NF3LNK,
  NF3REG,
  NFS3_OK,
  NFS3ERR_ACCES,
  NFS3ERR_BAD_COOKIE,
  NFS3ERR_EXIST,
  NFS3ERR_INVAL,
  NFS3ERR_ISDIR,
  NFS3ERR_NAMETOOLONG,
  NFS3ERR_NOENT,
  NFS3ERR_NOT_SYNC,
  NFS3ERR_NOTDIR,
  NFS3ERR_NOTEMPTY,
  NFS3ERR_ROFS,
  NFS3ERR_SERVERFAULT,
  NFS3ERR_STALE,
  NFS3ERR_TOOSMALL,
  NFS_MAX_RW,
  NFS_VERSION,
  NFSPROC3_ACCESS,
  NFSPROC3_COMMIT,
  NFSPROC3_CREATE,
  NFSPROC3_FSINFO,
  NFSPROC3_GETATTR,
  NFSPROC3_LINK,
  NFSPROC3_LOOKUP,
  NFSPROC3_MKDIR,
  NFSPROC3_MKNOD,
  NFSPROC3_NULL,
  NFSPROC3_PATHCONF,
  NFSPROC3_READ,
  NFSPROC3_READDIR,
  NFSPROC3_READDIRPLUS,
  NFSPROC3_READLINK,
  NFSPROC3_REMOVE,
  NFSPROC3_RENAME,
  NFSPROC3_RMDIR,
  NFSPROC3_SETATTR,
  NFSPROC3_SYMLINK,
  NFSPROC3_WRITE,
  STABLE_DATA_SYNC,
  STABLE_FILE_SYNC,
  STABLE_UNSTABLE,
} from "./types.ts";

interface Setup {
  provider: MemoryProvider;
  ctx: NfsContext;
  fh: FileHandleCodec;
}

function setup(opts?: ConstructorParameters<typeof MemoryProvider>[0]): Setup {
  const provider = new MemoryProvider(opts);
  const fh = makeFileHandleCodec(provider.serverId);
  const writeCache = new WriteCache();
  return { provider, ctx: { provider, fileHandle: fh, writeCache }, fh };
}

async function call(
  ctx: NfsContext,
  procedure: number,
  build: (w: XdrWriter) => void,
): Promise<XdrReader> {
  const w = new XdrWriter();
  build(w);
  const reader = new XdrReader(w.toBytes());
  const reply = await handleNfs(0xdeadbeef, procedure, NFS_VERSION, reader, ctx);
  return new XdrReader(reply);
}

/** Skip the standard RPC reply header and return the reader at the procedure status. */
function skipReplyHeader(r: XdrReader, expectedAccept = ACCEPT_SUCCESS): void {
  expect(r.readUint32()).toBe(0xdeadbeef); // xid
  expect(r.readUint32()).toBe(MSG_REPLY);
  expect(r.readUint32()).toBe(MSG_ACCEPTED);
  r.readUint32(); // verifier flavor
  r.readVarOpaque(400); // verifier body
  expect(r.readUint32()).toBe(expectedAccept);
}

function readFattr3(r: XdrReader): {
  type: number;
  mode: number;
  nlink: number;
  uid: number;
  gid: number;
  size: bigint;
  used: bigint;
  rdev1: number;
  rdev2: number;
  fsid: bigint;
  fileId: bigint;
} {
  const type = r.readUint32();
  const mode = r.readUint32();
  const nlink = r.readUint32();
  const uid = r.readUint32();
  const gid = r.readUint32();
  const size = r.readUint64();
  const used = r.readUint64();
  const rdev1 = r.readUint32();
  const rdev2 = r.readUint32();
  const fsid = r.readUint64();
  const fileId = r.readUint64();
  r.readUint32(); // atime.s
  r.readUint32(); // atime.ns
  r.readUint32(); // mtime.s
  r.readUint32(); // mtime.ns
  r.readUint32(); // ctime.s
  r.readUint32(); // ctime.ns
  return { type, mode, nlink, uid, gid, size, used, rdev1, rdev2, fsid, fileId };
}

function readPostOpAttr(r: XdrReader): ReturnType<typeof readFattr3> | null {
  if (!r.readBool()) return null;
  return readFattr3(r);
}

function readPostOpFh(r: XdrReader): Uint8Array | null {
  if (!r.readBool()) return null;
  return r.readVarOpaque(64);
}

function readWccAttr(r: XdrReader): { size: bigint; mtime: number; ctime: number } {
  const size = r.readUint64();
  const mtime = r.readUint32() * 1_000_000_000 + r.readUint32();
  const ctime = r.readUint32() * 1_000_000_000 + r.readUint32();
  return { size, mtime, ctime };
}

function readWccData(r: XdrReader): {
  pre: ReturnType<typeof readWccAttr> | null;
  post: ReturnType<typeof readFattr3> | null;
} {
  const pre = r.readBool() ? readWccAttr(r) : null;
  const post = r.readBool() ? readFattr3(r) : null;
  return { pre, post };
}

function writeSattrEmpty(w: XdrWriter): void {
  w.writeBool(false); // mode
  w.writeBool(false); // uid
  w.writeBool(false); // gid
  w.writeBool(false); // size
  w.writeUint32(0); // atime: DONT_CHANGE
  w.writeUint32(0); // mtime: DONT_CHANGE
}

function writeSattrSize(w: XdrWriter, size: bigint): void {
  w.writeBool(false);
  w.writeBool(false);
  w.writeBool(false);
  w.writeBool(true);
  w.writeUint64(size);
  w.writeUint32(0);
  w.writeUint32(0);
}

function writeSattrMode(w: XdrWriter, mode: number): void {
  w.writeBool(true);
  w.writeUint32(mode);
  w.writeBool(false);
  w.writeBool(false);
  w.writeBool(false);
  w.writeUint32(0);
  w.writeUint32(0);
}

// ============================================================================
// C0  NFSPROC3_NULL
// ============================================================================

describe("C0  NULL", () => {
  it("empty body yields ACCEPTED/SUCCESS", async () => {
    const { ctx } = setup();
    const r = await call(ctx, NFSPROC3_NULL, () => {});
    skipReplyHeader(r);
  });

  it("unknown procedure → ACCEPTED/PROC_UNAVAIL", async () => {
    const { ctx } = setup();
    const r = await call(ctx, 99, () => {});
    // Same RPC framing, but accept_status flips to PROC_UNAVAIL.
    skipReplyHeader(r, ACCEPT_PROC_UNAVAIL);
  });
});

// ============================================================================
// C1  GETATTR
// ============================================================================

describe("C1  GETATTR", () => {
  it(".1 root handle returns DIR fattr3", async () => {
    const { ctx, fh, provider } = setup();
    const handle = fh.encode(provider.rootId());
    const r = await call(ctx, NFSPROC3_GETATTR, (w) => w.writeVarOpaque(handle));
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3_OK);
    const a = readFattr3(r);
    expect(a.type).toBe(NF3DIR);
    expect(a.fileId).toBe(provider.rootId());
  });

  it(".2 stale serverId mismatch → STALE", async () => {
    const { ctx } = setup();
    // Encode using a different codec so the serverId bytes don't match.
    const stranger = makeFileHandleCodec(new Uint8Array(8));
    const r = await call(ctx, NFSPROC3_GETATTR, (w) => w.writeVarOpaque(stranger.encode(1n)));
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3ERR_STALE);
  });

  it(".3 unknown fileid (correct serverId) → STALE", async () => {
    const { ctx, fh } = setup();
    const r = await call(ctx, NFSPROC3_GETATTR, (w) => w.writeVarOpaque(fh.encode(9999n)));
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3ERR_STALE);
  });
});

// ============================================================================
// C2  LOOKUP
// ============================================================================

describe("C2  LOOKUP", () => {
  it(".1 present child returns OK + fh + attrs + dir_attrs", async () => {
    const { ctx, fh, provider } = setup({ initial: { "a.txt": "hi" } });
    const r = await call(ctx, NFSPROC3_LOOKUP, (w) => {
      w.writeVarOpaque(fh.encode(provider.rootId()));
      w.writeString("a.txt");
    });
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3_OK);
    const handle = r.readVarOpaque(64);
    expect(handle.length).toBe(20);
    const fileAttrs = readPostOpAttr(r);
    expect(fileAttrs?.type).toBe(NF3REG);
    expect(fileAttrs?.size).toBe(2n);
    const dirAttrs = readPostOpAttr(r);
    expect(dirAttrs?.type).toBe(NF3DIR);
  });

  it(".2 missing child → NOENT + dir_attrs", async () => {
    const { ctx, fh, provider } = setup();
    const r = await call(ctx, NFSPROC3_LOOKUP, (w) => {
      w.writeVarOpaque(fh.encode(provider.rootId()));
      w.writeString("nope.txt");
    });
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3ERR_NOENT);
    expect(readPostOpAttr(r)?.type).toBe(NF3DIR);
  });

  it('.3 name "." → self fh', async () => {
    const { ctx, fh, provider } = setup();
    const r = await call(ctx, NFSPROC3_LOOKUP, (w) => {
      w.writeVarOpaque(fh.encode(provider.rootId()));
      w.writeString(".");
    });
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3_OK);
    const handle = r.readVarOpaque(64);
    // "." resolves to dir itself
    const decoded = fh.decode(handle);
    expect(decoded.kind === "ok" && decoded.id).toBe(provider.rootId());
  });

  it('.4 name ".." on root → root', async () => {
    const { ctx, fh, provider } = setup();
    const r = await call(ctx, NFSPROC3_LOOKUP, (w) => {
      w.writeVarOpaque(fh.encode(provider.rootId()));
      w.writeString("..");
    });
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3_OK);
    const handle = r.readVarOpaque(64);
    const decoded = fh.decode(handle);
    expect(decoded.kind === "ok" && decoded.id).toBe(provider.rootId());
  });

  it(".5 256-byte name → NAMETOOLONG", async () => {
    const { ctx, fh, provider } = setup();
    const tooLong = "a".repeat(256);
    const r = await call(ctx, NFSPROC3_LOOKUP, (w) => {
      w.writeVarOpaque(fh.encode(provider.rootId()));
      w.writeString(tooLong);
    });
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3ERR_NAMETOOLONG);
  });

  it(".5b 255-byte UTF-8 name is accepted", async () => {
    const { ctx, fh, provider } = setup();
    const maxBytes = `${"é".repeat(127)}a`;
    const r = await call(ctx, NFSPROC3_LOOKUP, (w) => {
      w.writeVarOpaque(fh.encode(provider.rootId()));
      w.writeString(maxBytes);
    });
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3ERR_NOENT);
  });

  it(".5c 256-byte UTF-8 name → NAMETOOLONG", async () => {
    const { ctx, fh, provider } = setup();
    const tooLongUtf8 = "é".repeat(128);
    const r = await call(ctx, NFSPROC3_LOOKUP, (w) => {
      w.writeVarOpaque(fh.encode(provider.rootId()));
      w.writeString(tooLongUtf8);
    });
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3ERR_NAMETOOLONG);
  });

  it('.6 name with "/" → INVAL', async () => {
    const { ctx, fh, provider } = setup();
    const r = await call(ctx, NFSPROC3_LOOKUP, (w) => {
      w.writeVarOpaque(fh.encode(provider.rootId()));
      w.writeString("a/b");
    });
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3ERR_INVAL);
  });

  it(".7 empty filename → ACCES (RFC 1813 §3.2)", async () => {
    const { ctx, fh, provider } = setup();
    const r = await call(ctx, NFSPROC3_LOOKUP, (w) => {
      w.writeVarOpaque(fh.encode(provider.rootId()));
      w.writeString("");
    });
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3ERR_ACCES);
  });
});

// ============================================================================
// C3  ACCESS
// ============================================================================

describe("C3  ACCESS", () => {
  it(".1 RW provider grants requested R|L|M|X", async () => {
    const { ctx, fh, provider } = setup();
    const requested =
      ACCESS3_READ | ACCESS3_LOOKUP | ACCESS3_MODIFY | ACCESS3_EXTEND | ACCESS3_DELETE;
    const r = await call(ctx, NFSPROC3_ACCESS, (w) => {
      w.writeVarOpaque(fh.encode(provider.rootId()));
      w.writeUint32(requested);
    });
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3_OK);
    expect(readPostOpAttr(r)?.type).toBe(NF3DIR);
    expect(r.readUint32()).toBe(requested);
  });

  it(".2 RO provider drops MODIFY|EXTEND|DELETE bits", async () => {
    const { ctx, fh, provider } = setup({ capabilities: "read-only" });
    const requested = ACCESS3_READ | ACCESS3_MODIFY | ACCESS3_EXTEND | ACCESS3_DELETE;
    const r = await call(ctx, NFSPROC3_ACCESS, (w) => {
      w.writeVarOpaque(fh.encode(provider.rootId()));
      w.writeUint32(requested);
    });
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3_OK);
    readPostOpAttr(r);
    const granted = r.readUint32();
    expect(granted & ACCESS3_READ).toBe(ACCESS3_READ);
    expect(granted & ACCESS3_MODIFY).toBe(0);
    expect(granted & ACCESS3_EXTEND).toBe(0);
    expect(granted & ACCESS3_DELETE).toBe(0);
  });

  it(".2b directory: EXECUTE bit is masked off (RFC 1813 §3.3.4)", async () => {
    const { ctx, fh, provider } = setup();
    const requested = ACCESS3_READ | ACCESS3_LOOKUP | ACCESS3_EXECUTE;
    const r = await call(ctx, NFSPROC3_ACCESS, (w) => {
      w.writeVarOpaque(fh.encode(provider.rootId()));
      w.writeUint32(requested);
    });
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3_OK);
    readPostOpAttr(r);
    const granted = r.readUint32();
    expect(granted & ACCESS3_READ).toBe(ACCESS3_READ);
    expect(granted & ACCESS3_LOOKUP).toBe(ACCESS3_LOOKUP);
    expect(granted & ACCESS3_EXECUTE).toBe(0);
  });

  it(".2c regular file: LOOKUP and DELETE bits are masked off (RFC 1813 §3.3.4)", async () => {
    const { ctx, fh, provider } = setup({ initial: { "a.txt": "x" } });
    const id = (await provider.lookup(provider.rootId(), "a.txt"))!;
    const requested =
      ACCESS3_READ | ACCESS3_LOOKUP | ACCESS3_DELETE | ACCESS3_EXECUTE | ACCESS3_MODIFY;
    const r = await call(ctx, NFSPROC3_ACCESS, (w) => {
      w.writeVarOpaque(fh.encode(id));
      w.writeUint32(requested);
    });
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3_OK);
    readPostOpAttr(r);
    const granted = r.readUint32();
    expect(granted & ACCESS3_READ).toBe(ACCESS3_READ);
    expect(granted & ACCESS3_EXECUTE).toBe(ACCESS3_EXECUTE);
    expect(granted & ACCESS3_MODIFY).toBe(ACCESS3_MODIFY);
    expect(granted & ACCESS3_LOOKUP).toBe(0);
    expect(granted & ACCESS3_DELETE).toBe(0);
  });

  it(".3 stale handle → STALE", async () => {
    const { ctx, fh } = setup();
    const r = await call(ctx, NFSPROC3_ACCESS, (w) => {
      w.writeVarOpaque(fh.encode(9999n));
      w.writeUint32(ACCESS3_READ);
    });
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3ERR_STALE);
  });
});

// ============================================================================
// C4  READ
// ============================================================================

describe("C4  READ", () => {
  async function readAt(
    ctx: NfsContext,
    fh: FileHandleCodec,
    id: bigint,
    offset: bigint,
    count: number,
  ): Promise<XdrReader> {
    return call(ctx, NFSPROC3_READ, (w) => {
      w.writeVarOpaque(fh.encode(id));
      w.writeUint64(offset);
      w.writeUint32(count);
    });
  }

  it(".1 full read returns data + eof", async () => {
    const { ctx, fh, provider } = setup({ initial: { "a.txt": "hello" } });
    const id = (await provider.lookup(provider.rootId(), "a.txt"))!;
    const r = await readAt(ctx, fh, id, 0n, 5);
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3_OK);
    readPostOpAttr(r);
    expect(r.readUint32()).toBe(5); // count
    expect(r.readBool()).toBe(true); // eof
    expect(new TextDecoder().decode(r.readVarOpaque(1024 * 1024))).toBe("hello");
  });

  it(".2 partial read returns no eof", async () => {
    const { ctx, fh, provider } = setup({ initial: { "a.txt": "hello" } });
    const id = (await provider.lookup(provider.rootId(), "a.txt"))!;
    const r = await readAt(ctx, fh, id, 0n, 2);
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3_OK);
    readPostOpAttr(r);
    expect(r.readUint32()).toBe(2);
    expect(r.readBool()).toBe(false);
    expect(new TextDecoder().decode(r.readVarOpaque(1024 * 1024))).toBe("he");
  });

  it(".3 read at len returns 0 + eof", async () => {
    const { ctx, fh, provider } = setup({ initial: { "a.txt": "hello" } });
    const id = (await provider.lookup(provider.rootId(), "a.txt"))!;
    const r = await readAt(ctx, fh, id, 5n, 100);
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3_OK);
    readPostOpAttr(r);
    expect(r.readUint32()).toBe(0);
    expect(r.readBool()).toBe(true);
  });

  it(".6 read of directory → INVAL (RFC 1813 §3.3.6)", async () => {
    const { ctx, fh, provider } = setup();
    const r = await readAt(ctx, fh, provider.rootId(), 0n, 16);
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3ERR_INVAL);
  });
});

// ============================================================================
// C5  WRITE
// ============================================================================

describe("C5  WRITE", () => {
  it(".1 stable=FILE_SYNC writes content", async () => {
    const { ctx, fh, provider } = setup({ initial: { "a.txt": "XXXXX" } });
    const id = (await provider.lookup(provider.rootId(), "a.txt"))!;
    const data = new TextEncoder().encode("hi");
    const r = await call(ctx, NFSPROC3_WRITE, (w) => {
      w.writeVarOpaque(fh.encode(id));
      w.writeUint64(0n);
      w.writeUint32(data.length);
      w.writeUint32(STABLE_FILE_SYNC);
      w.writeVarOpaque(data);
    });
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3_OK);
    readWccData(r);
    expect(r.readUint32()).toBe(2); // count
    expect(r.readUint32()).toBe(STABLE_FILE_SYNC);
    const verifier = r.readFixedOpaque(8);
    expect(verifier.length).toBe(8);
    const after = await provider.read(id, 0n, 16);
    expect(new TextDecoder().decode(after?.data ?? new Uint8Array())).toBe("hiXXX");
  });

  it(".2 stable=UNSTABLE echoes committed=UNSTABLE + provider writeVerifier", async () => {
    const { ctx, fh, provider } = setup({ initial: { "a.txt": "" } });
    const id = (await provider.lookup(provider.rootId(), "a.txt"))!;
    const r = await call(ctx, NFSPROC3_WRITE, (w) => {
      w.writeVarOpaque(fh.encode(id));
      w.writeUint64(0n);
      w.writeUint32(1);
      w.writeUint32(STABLE_UNSTABLE);
      w.writeVarOpaque(new Uint8Array([0x41]));
    });
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3_OK);
    readWccData(r);
    r.readUint32(); // count
    // Provider honours the client's requested stability; not silently
    // promoted to FILE_SYNC.
    expect(r.readUint32()).toBe(STABLE_UNSTABLE);
    const verifier = r.readFixedOpaque(8);
    expect(verifier).toEqual(provider.writeVerifier);
  });

  it(".3 RO provider → ROFS", async () => {
    const { ctx, fh, provider } = setup({
      initial: { "a.txt": "" },
      capabilities: "read-only",
    });
    const id = (await provider.lookup(provider.rootId(), "a.txt"))!;
    const r = await call(ctx, NFSPROC3_WRITE, (w) => {
      w.writeVarOpaque(fh.encode(id));
      w.writeUint64(0n);
      w.writeUint32(1);
      w.writeUint32(STABLE_FILE_SYNC);
      w.writeVarOpaque(new Uint8Array([0x42]));
    });
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3ERR_ROFS);
  });

  it(".5 data length mismatch → GARBAGE_ARGS at RPC layer", async () => {
    const { ctx, fh, provider } = setup({ initial: { "a.txt": "" } });
    const id = (await provider.lookup(provider.rootId(), "a.txt"))!;
    await expect(
      call(ctx, NFSPROC3_WRITE, (w) => {
        w.writeVarOpaque(fh.encode(id));
        w.writeUint64(0n);
        w.writeUint32(10); // claim 10
        w.writeUint32(STABLE_FILE_SYNC);
        w.writeVarOpaque(new Uint8Array([1, 2, 3])); // give 3
      }),
    ).rejects.toBeInstanceOf(XdrError);
  });

  it(".6 write to directory → INVAL (RFC 1813 §3.3.7)", async () => {
    const { ctx, fh, provider } = setup();
    const r = await call(ctx, NFSPROC3_WRITE, (w) => {
      w.writeVarOpaque(fh.encode(provider.rootId()));
      w.writeUint64(0n);
      w.writeUint32(1);
      w.writeUint32(STABLE_FILE_SYNC);
      w.writeVarOpaque(new Uint8Array([0]));
    });
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3ERR_INVAL);
  });

  it(".6b UNSTABLE write to a vanished file → STALE, not OK", async () => {
    const { ctx, fh, provider } = setup({ initial: { "a.txt": "" } });
    const id = (await provider.lookup(provider.rootId(), "a.txt"))!;
    // Capture handle while live, then delete the file out from under it.
    await provider.remove(provider.rootId(), "a.txt");
    const r = await call(ctx, NFSPROC3_WRITE, (w) => {
      w.writeVarOpaque(fh.encode(id));
      w.writeUint64(0n);
      w.writeUint32(1);
      w.writeUint32(STABLE_UNSTABLE);
      w.writeVarOpaque(new Uint8Array([0x41]));
    });
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3ERR_STALE);
  });

  it(".6c count above wtmax short-writes instead of surfacing GARBAGE_ARGS", async () => {
    const { ctx, fh, provider } = setup({ initial: { "a.txt": "" } });
    const id = (await provider.lookup(provider.rootId(), "a.txt"))!;
    const data = new Uint8Array(NFS_MAX_RW + 1);
    data.fill(0x61);

    const r = await call(ctx, NFSPROC3_WRITE, (w) => {
      w.writeVarOpaque(fh.encode(id));
      w.writeUint64(0n);
      w.writeUint32(data.length);
      w.writeUint32(STABLE_FILE_SYNC);
      w.writeVarOpaque(data);
    });
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3_OK);
    readWccData(r);
    expect(r.readUint32()).toBe(NFS_MAX_RW);
    expect(r.readUint32()).toBe(STABLE_FILE_SYNC);
    r.readFixedOpaque(8);
    const after = await provider.read(id, 0n, NFS_MAX_RW + 32);
    expect(after?.data.length).toBe(NFS_MAX_RW);
  });

  it(".7 UNSTABLE writes are buffered until COMMIT; provider only sees the flushed range", async () => {
    const base = new MemoryProvider({ initial: { "a.txt": "" } });
    const seenOffsets: bigint[] = [];
    const spiedWrite: MemoryProvider["write"] = async (id, offset, data, stable) => {
      seenOffsets.push(offset);
      return base.write(id, offset, data, stable);
    };
    const provider = wrapProvider(base, "write", spiedWrite);
    const fh = makeFileHandleCodec(provider.serverId);
    const ctx: NfsContext = { provider, fileHandle: fh, writeCache: new WriteCache() };
    const id = (await base.lookup(base.rootId(), "a.txt"))!;

    const writeUnstable = (offset: bigint, body: string): Promise<XdrReader> =>
      call(ctx, NFSPROC3_WRITE, (w) => {
        const bytes = new TextEncoder().encode(body);
        w.writeVarOpaque(fh.encode(id));
        w.writeUint64(offset);
        w.writeUint32(bytes.length);
        w.writeUint32(STABLE_UNSTABLE);
        w.writeVarOpaque(bytes);
      });

    await writeUnstable(0n, "aa");
    await writeUnstable(2n, "bb");
    // Nothing has reached the provider yet.
    expect(seenOffsets).toEqual([]);
    expect((await base.read(id, 0n, 16))?.data.length).toBe(0);

    // COMMIT flushes all buffered chunks in arrival order.
    const commitReply = await call(ctx, NFSPROC3_COMMIT, (w) => {
      w.writeVarOpaque(fh.encode(id));
      w.writeUint64(0n);
      w.writeUint32(0);
    });
    skipReplyHeader(commitReply);
    expect(commitReply.readUint32()).toBe(NFS3_OK);
    expect(seenOffsets).toEqual([0n, 2n]);
    const after = await base.read(id, 0n, 16);
    expect(new TextDecoder().decode(after?.data ?? new Uint8Array())).toBe("aabb");
  });

  it(".8 READ drains buffered UNSTABLE writes so clients see their own bytes", async () => {
    const { ctx, fh, provider } = setup({ initial: { "a.txt": "" } });
    const id = (await provider.lookup(provider.rootId(), "a.txt"))!;
    await call(ctx, NFSPROC3_WRITE, (w) => {
      w.writeVarOpaque(fh.encode(id));
      w.writeUint64(0n);
      w.writeUint32(3);
      w.writeUint32(STABLE_UNSTABLE);
      w.writeVarOpaque(new TextEncoder().encode("abc"));
    });
    const readReply = await call(ctx, NFSPROC3_READ, (w) => {
      w.writeVarOpaque(fh.encode(id));
      w.writeUint64(0n);
      w.writeUint32(16);
    });
    skipReplyHeader(readReply);
    expect(readReply.readUint32()).toBe(NFS3_OK);
    readPostOpAttr(readReply);
    const count = readReply.readUint32();
    readReply.readBool(); // eof
    const data = readReply.readVarOpaque(1024 * 1024);
    expect(count).toBe(3);
    expect(new TextDecoder().decode(data)).toBe("abc");
  });
});

// ============================================================================
// C6  CREATE
// ============================================================================

describe("C6  CREATE", () => {
  it(".1 UNCHECKED creates a new file", async () => {
    const { ctx, fh, provider } = setup();
    const r = await call(ctx, NFSPROC3_CREATE, (w) => {
      w.writeVarOpaque(fh.encode(provider.rootId()));
      w.writeString("new.txt");
      w.writeUint32(CREATE_UNCHECKED);
      writeSattrEmpty(w);
    });
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3_OK);
    const handle = readPostOpFh(r);
    expect(handle?.length).toBe(20);
    expect(readPostOpAttr(r)?.type).toBe(NF3REG);
    readWccData(r);
    expect(await provider.lookup(provider.rootId(), "new.txt")).not.toBeNull();
  });

  it(".4 GUARDED on existing → EXIST + wcc", async () => {
    const { ctx, fh, provider } = setup({ initial: { "a.txt": "hi" } });
    const r = await call(ctx, NFSPROC3_CREATE, (w) => {
      w.writeVarOpaque(fh.encode(provider.rootId()));
      w.writeString("a.txt");
      w.writeUint32(CREATE_GUARDED);
      writeSattrEmpty(w);
    });
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3ERR_EXIST);
    const wcc = readWccData(r);
    expect(wcc.post?.type).toBe(NF3DIR);
  });

  it(".5/.6 EXCLUSIVE retry with same verifier returns same fh", async () => {
    const { ctx, fh, provider } = setup();
    const verifier = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const reply1 = await call(ctx, NFSPROC3_CREATE, (w) => {
      w.writeVarOpaque(fh.encode(provider.rootId()));
      w.writeString("exc.txt");
      w.writeUint32(CREATE_EXCLUSIVE);
      w.writeFixedOpaque(verifier);
    });
    skipReplyHeader(reply1);
    expect(reply1.readUint32()).toBe(NFS3_OK);
    const handle1 = readPostOpFh(reply1)!;

    const reply2 = await call(ctx, NFSPROC3_CREATE, (w) => {
      w.writeVarOpaque(fh.encode(provider.rootId()));
      w.writeString("exc.txt");
      w.writeUint32(CREATE_EXCLUSIVE);
      w.writeFixedOpaque(verifier);
    });
    skipReplyHeader(reply2);
    expect(reply2.readUint32()).toBe(NFS3_OK);
    const handle2 = readPostOpFh(reply2)!;
    expect(Array.from(handle2)).toEqual(Array.from(handle1));
  });

  it(".7 EXCLUSIVE with different verifier → EXIST", async () => {
    const { ctx, fh, provider } = setup();
    await call(ctx, NFSPROC3_CREATE, (w) => {
      w.writeVarOpaque(fh.encode(provider.rootId()));
      w.writeString("exc.txt");
      w.writeUint32(CREATE_EXCLUSIVE);
      w.writeFixedOpaque(new Uint8Array(8));
    });
    const reply = await call(ctx, NFSPROC3_CREATE, (w) => {
      w.writeVarOpaque(fh.encode(provider.rootId()));
      w.writeString("exc.txt");
      w.writeUint32(CREATE_EXCLUSIVE);
      w.writeFixedOpaque(new Uint8Array([9, 9, 9, 9, 9, 9, 9, 9]));
    });
    skipReplyHeader(reply);
    expect(reply.readUint32()).toBe(NFS3ERR_EXIST);
  });

  it(".8 RO provider → ROFS", async () => {
    const { ctx, fh, provider } = setup({ capabilities: "read-only" });
    const r = await call(ctx, NFSPROC3_CREATE, (w) => {
      w.writeVarOpaque(fh.encode(provider.rootId()));
      w.writeString("x.txt");
      w.writeUint32(CREATE_UNCHECKED);
      writeSattrEmpty(w);
    });
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3ERR_ROFS);
  });
});

// ============================================================================
// C7  MKDIR
// ============================================================================

describe("C7  MKDIR", () => {
  it(".1 new name creates dir", async () => {
    const { ctx, fh, provider } = setup();
    const r = await call(ctx, NFSPROC3_MKDIR, (w) => {
      w.writeVarOpaque(fh.encode(provider.rootId()));
      w.writeString("sub");
      writeSattrEmpty(w);
    });
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3_OK);
    readPostOpFh(r);
    expect(readPostOpAttr(r)?.type).toBe(NF3DIR);
  });

  it(".2 existing name → EXIST", async () => {
    const { ctx, fh, provider } = setup();
    await provider.mkdir(provider.rootId(), "sub", {});
    const r = await call(ctx, NFSPROC3_MKDIR, (w) => {
      w.writeVarOpaque(fh.encode(provider.rootId()));
      w.writeString("sub");
      writeSattrEmpty(w);
    });
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3ERR_EXIST);
  });
});

// ============================================================================
// C8  REMOVE / RMDIR
// ============================================================================

describe("C8  REMOVE / RMDIR", () => {
  it(".1 remove existing file", async () => {
    const { ctx, fh, provider } = setup({ initial: { "a.txt": "x" } });
    const r = await call(ctx, NFSPROC3_REMOVE, (w) => {
      w.writeVarOpaque(fh.encode(provider.rootId()));
      w.writeString("a.txt");
    });
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3_OK);
    expect(await provider.lookup(provider.rootId(), "a.txt")).toBeNull();
  });

  it(".2 missing file → NOENT", async () => {
    const { ctx, fh, provider } = setup();
    const r = await call(ctx, NFSPROC3_REMOVE, (w) => {
      w.writeVarOpaque(fh.encode(provider.rootId()));
      w.writeString("nope.txt");
    });
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3ERR_NOENT);
  });

  it(".3 rmdir non-empty → NOTEMPTY", async () => {
    const { ctx, fh, provider } = setup({ initial: { "d/x": "x" } });
    const r = await call(ctx, NFSPROC3_RMDIR, (w) => {
      w.writeVarOpaque(fh.encode(provider.rootId()));
      w.writeString("d");
    });
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3ERR_NOTEMPTY);
  });
});

// ============================================================================
// C9  RENAME
// ============================================================================

describe("C9  RENAME", () => {
  it(".1 same-dir rename", async () => {
    const { ctx, fh, provider } = setup({ initial: { "a.txt": "A" } });
    const r = await call(ctx, NFSPROC3_RENAME, (w) => {
      w.writeVarOpaque(fh.encode(provider.rootId()));
      w.writeString("a.txt");
      w.writeVarOpaque(fh.encode(provider.rootId()));
      w.writeString("b.txt");
    });
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3_OK);
    expect(await provider.lookup(provider.rootId(), "a.txt")).toBeNull();
    expect(await provider.lookup(provider.rootId(), "b.txt")).not.toBeNull();
  });

  it(".5 source missing → NOENT", async () => {
    const { ctx, fh, provider } = setup();
    const r = await call(ctx, NFSPROC3_RENAME, (w) => {
      w.writeVarOpaque(fh.encode(provider.rootId()));
      w.writeString("missing.txt");
      w.writeVarOpaque(fh.encode(provider.rootId()));
      w.writeString("x.txt");
    });
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3ERR_NOENT);
  });
});

// ============================================================================
// C10 SETATTR
// ============================================================================

describe("C10 SETATTR", () => {
  it(".1 truncate via size", async () => {
    const { ctx, fh, provider } = setup({ initial: { "a.txt": "hello" } });
    const id = (await provider.lookup(provider.rootId(), "a.txt"))!;
    const r = await call(ctx, NFSPROC3_SETATTR, (w) => {
      w.writeVarOpaque(fh.encode(id));
      writeSattrSize(w, 0n);
      w.writeBool(false); // no guard
    });
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3_OK);
    const wcc = readWccData(r);
    expect(wcc.post?.size).toBe(0n);
  });

  it(".5 sattrguard3 mismatch → NOT_SYNC", async () => {
    const { ctx, fh, provider } = setup({ initial: { "a.txt": "hi" } });
    const id = (await provider.lookup(provider.rootId(), "a.txt"))!;
    const wrongGuard = { seconds: 0, nseconds: 0 }; // never matches the live ctime
    const r = await call(ctx, NFSPROC3_SETATTR, (w) => {
      w.writeVarOpaque(fh.encode(id));
      writeSattrMode(w, 0o600);
      w.writeBool(true);
      w.writeUint32(wrongGuard.seconds);
      w.writeUint32(wrongGuard.nseconds);
    });
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3ERR_NOT_SYNC);
  });

  it(".6 RO provider → ROFS", async () => {
    const { ctx, fh, provider } = setup({
      initial: { "a.txt": "hi" },
      capabilities: "read-only",
    });
    const id = (await provider.lookup(provider.rootId(), "a.txt"))!;
    const r = await call(ctx, NFSPROC3_SETATTR, (w) => {
      w.writeVarOpaque(fh.encode(id));
      writeSattrMode(w, 0o600);
      w.writeBool(false);
    });
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3ERR_ROFS);
  });
});

// ============================================================================
// C11 READDIR
// ============================================================================

describe("C11 READDIR", () => {
  it('.1 cookie=0/verf=0 returns entries (incl. "." and "..")', async () => {
    const { ctx, fh, provider } = setup({
      initial: { "a.txt": "1", "b.txt": "2", "c.txt": "3" },
    });
    const r = await call(ctx, NFSPROC3_READDIR, (w) => {
      w.writeVarOpaque(fh.encode(provider.rootId()));
      w.writeUint64(0n);
      w.writeFixedOpaque(new Uint8Array(8));
      w.writeUint32(8192);
    });
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3_OK);
    readPostOpAttr(r);
    r.readFixedOpaque(8); // cookieverf
    const names: string[] = [];
    while (r.readBool()) {
      r.readUint64(); // fileid
      names.push(r.readString(256));
      r.readUint64(); // cookie
    }
    expect(names.sort()).toEqual([".", "..", "a.txt", "b.txt", "c.txt"]);
    expect(r.readBool()).toBe(true); // eof
  });

  it('.1b "." maps to self, ".." on root maps to root', async () => {
    const { ctx, fh, provider } = setup();
    const r = await call(ctx, NFSPROC3_READDIR, (w) => {
      w.writeVarOpaque(fh.encode(provider.rootId()));
      w.writeUint64(0n);
      w.writeFixedOpaque(new Uint8Array(8));
      w.writeUint32(8192);
    });
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3_OK);
    readPostOpAttr(r);
    r.readFixedOpaque(8); // cookieverf
    const seen: Array<{ name: string; fileId: bigint }> = [];
    while (r.readBool()) {
      const fileId = r.readUint64();
      const name = r.readString(256);
      r.readUint64(); // cookie
      seen.push({ name, fileId });
    }
    const dot = seen.find((e) => e.name === ".");
    const dotDot = seen.find((e) => e.name === "..");
    expect(dot?.fileId).toBe(provider.rootId());
    expect(dotDot?.fileId).toBe(provider.rootId());
  });

  it(".6 readdir on file → NOTDIR", async () => {
    const { ctx, fh, provider } = setup({ initial: { "a.txt": "x" } });
    const id = (await provider.lookup(provider.rootId(), "a.txt"))!;
    const r = await call(ctx, NFSPROC3_READDIR, (w) => {
      w.writeVarOpaque(fh.encode(id));
      w.writeUint64(0n);
      w.writeFixedOpaque(new Uint8Array(8));
      w.writeUint32(8192);
    });
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3ERR_NOTDIR);
  });

  it(".3 stale verifier (after a mutation) → BAD_COOKIE", async () => {
    const { ctx, fh, provider } = setup({
      initial: { "a.txt": "1", "b.txt": "2" },
    });
    // Capture a verifier from the first READDIR.
    const first = await call(ctx, NFSPROC3_READDIR, (w) => {
      w.writeVarOpaque(fh.encode(provider.rootId()));
      w.writeUint64(0n);
      w.writeFixedOpaque(new Uint8Array(8));
      // resok fixed overhead is 104 (88+8+4+4); any usable count must clear
      // that and still have room for at least one entry. 150 keeps the reply
      // partial without tripping TOOSMALL.
      w.writeUint32(150);
    });
    skipReplyHeader(first);
    expect(first.readUint32()).toBe(NFS3_OK);
    first.readBool(); // post_op_attr present
    // Skip the rest of the dir-attrs (fattr3 = 21 u32 fields).
    for (let i = 0; i < 21; i++) first.readUint32();
    const verifier = first.readFixedOpaque(8);
    let lastCookie = 0n;
    while (first.readBool()) {
      first.readUint64(); // fileid
      first.readString(256);
      lastCookie = first.readUint64();
    }
    // Mutate the dir between calls — must invalidate the cursor.
    await provider.create(provider.rootId(), "c.txt", {
      mode: "unchecked",
      attrs: {},
    });

    const second = await call(ctx, NFSPROC3_READDIR, (w) => {
      w.writeVarOpaque(fh.encode(provider.rootId()));
      w.writeUint64(lastCookie);
      w.writeFixedOpaque(verifier);
      w.writeUint32(8192);
    });
    skipReplyHeader(second);
    expect(second.readUint32()).toBe(NFS3ERR_BAD_COOKIE);
  });

  it(".7 same verifier across calls when dir is stable", async () => {
    const { ctx, fh, provider } = setup({ initial: { "a.txt": "1" } });
    const buildArgs = (w: XdrWriter) => {
      w.writeVarOpaque(fh.encode(provider.rootId()));
      w.writeUint64(0n);
      w.writeFixedOpaque(new Uint8Array(8));
      w.writeUint32(8192);
    };
    const a = await call(ctx, NFSPROC3_READDIR, buildArgs);
    const b = await call(ctx, NFSPROC3_READDIR, buildArgs);
    const verfA = readReaddirVerifier(a);
    const verfB = readReaddirVerifier(b);
    expect(Array.from(verfA)).toEqual(Array.from(verfB));
  });
});

function readReaddirVerifier(r: XdrReader): Uint8Array {
  skipReplyHeader(r);
  expect(r.readUint32()).toBe(NFS3_OK);
  r.readBool(); // post_op_attr present flag
  for (let i = 0; i < 21; i++) r.readUint32(); // fattr3
  return r.readFixedOpaque(8);
}

// ============================================================================
// C12 READDIRPLUS
// ============================================================================

describe("C12 READDIRPLUS", () => {
  it(".2 each entry has post_op_attr and post_op_fh3", async () => {
    const { ctx, fh, provider } = setup({ initial: { "a.txt": "1", "b.txt": "22" } });
    const r = await call(ctx, NFSPROC3_READDIRPLUS, (w) => {
      w.writeVarOpaque(fh.encode(provider.rootId()));
      w.writeUint64(0n);
      w.writeFixedOpaque(new Uint8Array(8));
      w.writeUint32(8192); // dircount (advisory)
      w.writeUint32(8192); // maxcount
    });
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3_OK);
    readPostOpAttr(r);
    r.readFixedOpaque(8);
    const seen: Array<{ name: string; type: number }> = [];
    while (r.readBool()) {
      r.readUint64(); // fileid
      const name = r.readString(256);
      r.readUint64(); // cookie
      const attrs = readPostOpAttr(r);
      expect(attrs).not.toBeNull();
      seen.push({ name, type: attrs!.type });
      expect(readPostOpFh(r)?.length).toBe(20);
    }
    // "." + ".." (both DIR) + a.txt + b.txt (both REG).
    expect(seen.map((e) => e.name).sort()).toEqual([".", "..", "a.txt", "b.txt"]);
    const byName = new Map(seen.map((e) => [e.name, e.type]));
    expect(byName.get(".")).toBe(NF3DIR);
    expect(byName.get("..")).toBe(NF3DIR);
    expect(byName.get("a.txt")).toBe(NF3REG);
    expect(byName.get("b.txt")).toBe(NF3REG);
    expect(r.readBool()).toBe(true);
  });

  it(".3 too-small maxcount returns TOOSMALL instead of a zero-progress reply", async () => {
    const { ctx, fh, provider } = setup({ initial: { "a.txt": "1" } });
    const r = await call(ctx, NFSPROC3_READDIRPLUS, (w) => {
      w.writeVarOpaque(fh.encode(provider.rootId()));
      w.writeUint64(0n);
      w.writeFixedOpaque(new Uint8Array(8));
      w.writeUint32(8192);
      w.writeUint32(120);
    });
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3ERR_TOOSMALL);
    expect(readPostOpAttr(r)?.type).toBe(NF3DIR);
  });

  it(".4 maxcount bounds resok body only, not RPC envelope (RFC 1813 §3.3.17)", async () => {
    const { ctx, fh, provider } = setup({ initial: { "a.txt": "1" } });
    // Two-pass measurement: first issue an unconstrained call to learn the
    // resok body size, then re-issue with maxcount equal to that size. The
    // old code budgeted the RPC reply header + nfsstat3 against maxcount, so
    // this exact-fit replay would TOOSMALL even though the resok itself fits.
    const big = await call(ctx, NFSPROC3_READDIRPLUS, (w) => {
      w.writeVarOpaque(fh.encode(provider.rootId()));
      w.writeUint64(0n);
      w.writeFixedOpaque(new Uint8Array(8));
      w.writeUint32(8192);
      w.writeUint32(8192);
    });
    skipReplyHeader(big);
    expect(big.readUint32()).toBe(NFS3_OK);
    const resokStart = big.position;
    readPostOpAttr(big);
    big.readFixedOpaque(8); // cookieverf
    while (big.readBool()) {
      big.readUint64(); // fileid
      big.readString(256);
      big.readUint64(); // cookie
      readPostOpAttr(big);
      readPostOpFh(big);
    }
    big.readBool(); // eof
    const resokBytes = big.position - resokStart;

    const tight = await call(ctx, NFSPROC3_READDIRPLUS, (w) => {
      w.writeVarOpaque(fh.encode(provider.rootId()));
      w.writeUint64(0n);
      w.writeFixedOpaque(new Uint8Array(8));
      w.writeUint32(8192);
      w.writeUint32(resokBytes);
    });
    skipReplyHeader(tight);
    expect(tight.readUint32()).toBe(NFS3_OK);
  });
});

// ============================================================================
// C13 COMMIT
// ============================================================================

describe("C13 COMMIT", () => {
  it(".1 returns provider writeverf", async () => {
    const { ctx, fh, provider } = setup({ initial: { "a.txt": "x" } });
    const id = (await provider.lookup(provider.rootId(), "a.txt"))!;
    const r = await call(ctx, NFSPROC3_COMMIT, (w) => {
      w.writeVarOpaque(fh.encode(id));
      w.writeUint64(0n);
      w.writeUint32(0);
    });
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3_OK);
    readWccData(r);
    const verifier = r.readFixedOpaque(8);
    expect(verifier).toEqual(provider.writeVerifier);
  });

  it(".2 provider has no commit (zero verifier) → OK + zero verifier", async () => {
    const base = new MemoryProvider({ initial: { "a.txt": "x" } });
    const id = (await base.lookup(base.rootId(), "a.txt"))!;
    // Provider that considers data always stable (e.g. synchronous backend).
    const alwaysStable: MemoryProvider["commit"] = async () => new Uint8Array(8);
    const provider = wrapProvider(base, "commit", alwaysStable);
    const fh = makeFileHandleCodec(provider.serverId);
    const ctx: NfsContext = { provider, fileHandle: fh, writeCache: new WriteCache() };
    const r = await call(ctx, NFSPROC3_COMMIT, (w) => {
      w.writeVarOpaque(fh.encode(id));
      w.writeUint64(0n);
      w.writeUint32(0);
    });
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3_OK);
    readWccData(r);
    const verifier = r.readFixedOpaque(8);
    expect(Array.from(verifier)).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
  });

  it(".3 stale handle → STALE + wcc_data", async () => {
    const { ctx, fh } = setup();
    const r = await call(ctx, NFSPROC3_COMMIT, (w) => {
      w.writeVarOpaque(fh.encode(9999n));
      w.writeUint64(0n);
      w.writeUint32(0);
    });
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3ERR_STALE);
    // wcc_data is part of the failure reply shape.
    const wcc = readWccData(r);
    expect(wcc.pre).toBeNull();
    expect(wcc.post).toBeNull();
  });

  it(".4 live non-regular handle → INVAL + wcc_data", async () => {
    const { ctx, fh, provider } = setup();
    const r = await call(ctx, NFSPROC3_COMMIT, (w) => {
      w.writeVarOpaque(fh.encode(provider.rootId()));
      w.writeUint64(0n);
      w.writeUint32(0);
    });
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3ERR_INVAL);
    const wcc = readWccData(r);
    expect(wcc.pre).not.toBeNull();
    expect(wcc.post?.type).toBe(NF3DIR);
  });

  it("provider.commit throws → SERVERFAULT + wcc_data", async () => {
    const base = new MemoryProvider({ initial: { "a.txt": "x" } });
    const id = (await base.lookup(base.rootId(), "a.txt"))!;
    const failing: MemoryProvider["commit"] = async () => {
      throw new Error("commit died");
    };
    const provider = wrapProvider(base, "commit", failing);
    const fh = makeFileHandleCodec(provider.serverId);
    const ctx: NfsContext = { provider, fileHandle: fh, writeCache: new WriteCache() };
    const r = await call(ctx, NFSPROC3_COMMIT, (w) => {
      w.writeVarOpaque(fh.encode(id));
      w.writeUint64(0n);
      w.writeUint32(0);
    });
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3ERR_SERVERFAULT);
    readWccData(r); // must parse cleanly
  });
});

// ============================================================================
// C14 READLINK / SYMLINK
// ============================================================================

describe("C14 READLINK / SYMLINK", () => {
  it(".3 SYMLINK then READLINK round-trip", async () => {
    const { ctx, fh, provider } = setup();
    const create = await call(ctx, NFSPROC3_SYMLINK, (w) => {
      w.writeVarOpaque(fh.encode(provider.rootId()));
      w.writeString("link");
      writeSattrEmpty(w);
      w.writeString("../target");
    });
    skipReplyHeader(create);
    expect(create.readUint32()).toBe(NFS3_OK);
    const handle = readPostOpFh(create)!;
    expect(readPostOpAttr(create)?.type).toBe(NF3LNK);

    const read = await call(ctx, NFSPROC3_READLINK, (w) => {
      w.writeVarOpaque(handle);
    });
    skipReplyHeader(read);
    expect(read.readUint32()).toBe(NFS3_OK);
    readPostOpAttr(read);
    expect(read.readString()).toBe("../target");
  });

  it(".2 READLINK on file → INVAL", async () => {
    const { ctx, fh, provider } = setup({ initial: { "a.txt": "x" } });
    const id = (await provider.lookup(provider.rootId(), "a.txt"))!;
    const r = await call(ctx, NFSPROC3_READLINK, (w) => {
      w.writeVarOpaque(fh.encode(id));
    });
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3ERR_INVAL);
  });
});

// ============================================================================
// C15 FSINFO / PATHCONF
// ============================================================================

describe("C15 FSINFO / PATHCONF", () => {
  it("FSINFO advertises 1 MiB transfer sizes and 8 TiB max file size", async () => {
    const { ctx, fh, provider } = setup();
    const r = await call(ctx, NFSPROC3_FSINFO, (w) => {
      w.writeVarOpaque(fh.encode(provider.rootId()));
    });
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3_OK);
    readPostOpAttr(r);
    expect(r.readUint32()).toBe(1024 * 1024); // rtmax
    r.readUint32(); // rtpref
    r.readUint32(); // rtmult
    expect(r.readUint32()).toBe(1024 * 1024); // wtmax
  });

  it("PATHCONF reports name_max=255 and case_preserving=true", async () => {
    const { ctx, fh, provider } = setup();
    const r = await call(ctx, NFSPROC3_PATHCONF, (w) => {
      w.writeVarOpaque(fh.encode(provider.rootId()));
    });
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3_OK);
    readPostOpAttr(r);
    r.readUint32(); // linkmax
    expect(r.readUint32()).toBe(255); // name_max
    expect(r.readBool()).toBe(true); // no_trunc
    expect(r.readBool()).toBe(false); // chown_restricted
    expect(r.readBool()).toBe(false); // case_insensitive
    expect(r.readBool()).toBe(true); // case_preserving
  });
});

// ============================================================================
// Gap-fill tests — edge cases from ISSUE-0026 §C not covered above.
// ============================================================================

/**
 * Delegating wrapper. MemoryProvider uses private fields, which Proxy cannot
 * forward, so we build a plain `FileSystemProvider`-shaped object that
 * forwards every method and lets a test override a single one.
 */
function wrapProvider<
  K extends keyof MemoryProvider & ("write" | "commit" | "read" | "getattr" | "lookup" | "readdir"),
>(base: MemoryProvider, key: K, impl: MemoryProvider[K]): FileSystemProvider {
  const delegated: Record<string, unknown> = {};
  for (const m of [
    "lookup",
    "getattr",
    "setattr",
    "read",
    "readdir",
    "readlink",
    "write",
    "commit",
    "create",
    "mkdir",
    "symlink",
    "remove",
    "rename",
  ] as const) {
    const fn = base[m];
    delegated[m] = (...args: unknown[]) => (fn as (...a: unknown[]) => unknown).apply(base, args);
  }
  delegated[key as string] = impl;
  return Object.assign(Object.create(null), delegated, {
    get capabilities() {
      return base.capabilities;
    },
    get serverId() {
      return base.serverId;
    },
    get writeVerifier() {
      return base.writeVerifier;
    },
    rootId: () => base.rootId(),
  }) as FileSystemProvider;
}

describe("C5  WRITE — additional modes", () => {
  it(".4 stable=DATA_SYNC is forwarded to the provider AND echoed in the reply", async () => {
    const base = new MemoryProvider({ initial: { "a.txt": "" } });
    const seen: string[] = [];
    const spiedWrite: MemoryProvider["write"] = async (id, offset, data, stable) => {
      seen.push(stable);
      return base.write(id, offset, data, stable);
    };
    const provider = wrapProvider(base, "write", spiedWrite);
    const fh = makeFileHandleCodec(provider.serverId);
    const ctx: NfsContext = { provider, fileHandle: fh, writeCache: new WriteCache() };
    const id = (await base.lookup(base.rootId(), "a.txt"))!;
    const r = await call(ctx, NFSPROC3_WRITE, (w) => {
      w.writeVarOpaque(fh.encode(id));
      w.writeUint64(0n);
      w.writeUint32(3);
      w.writeUint32(STABLE_DATA_SYNC);
      w.writeVarOpaque(new TextEncoder().encode("abc"));
    });
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3_OK);
    readWccData(r);
    r.readUint32(); // count
    // Spec "no FILE_SYNC hardcode": the provider must NOT silently promote
    // DATA_SYNC to FILE_SYNC. The reply must echo what the client asked for.
    expect(r.readUint32()).toBe(STABLE_DATA_SYNC);
    expect(seen).toEqual(["data-sync"]);
  });

  it(".4 partial write — provider returns count < requested, handler echoes it", async () => {
    const base = new MemoryProvider({ initial: { "a.txt": "" } });
    const shortWrite: MemoryProvider["write"] = async () => ({
      count: 1,
      committed: "file-sync",
      verifier: base.writeVerifier,
    });
    const provider = wrapProvider(base, "write", shortWrite);
    const fh = makeFileHandleCodec(provider.serverId);
    const ctx: NfsContext = { provider, fileHandle: fh, writeCache: new WriteCache() };
    const id = (await base.lookup(base.rootId(), "a.txt"))!;
    const r = await call(ctx, NFSPROC3_WRITE, (w) => {
      w.writeVarOpaque(fh.encode(id));
      w.writeUint64(0n);
      w.writeUint32(3);
      w.writeUint32(STABLE_FILE_SYNC);
      w.writeVarOpaque(new TextEncoder().encode("abc"));
    });
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3_OK);
    readWccData(r);
    expect(r.readUint32()).toBe(1); // short count echoed to the client
  });
});

describe("C6  CREATE — additional cases", () => {
  it(".2 UNCHECKED on an existing name returns the existing handle", async () => {
    const { ctx, fh, provider } = setup({ initial: { "a.txt": "hello" } });
    const originalId = (await provider.lookup(provider.rootId(), "a.txt"))!;
    const r = await call(ctx, NFSPROC3_CREATE, (w) => {
      w.writeVarOpaque(fh.encode(provider.rootId()));
      w.writeString("a.txt");
      w.writeUint32(CREATE_UNCHECKED);
      writeSattrEmpty(w);
    });
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3_OK);
    const handle = readPostOpFh(r);
    expect(handle?.length).toBe(20);
    // UNCHECKED on an existing file must NOT allocate a new fileId.
    const decoded = fh.decode(handle!);
    expect(decoded.kind === "ok" && decoded.id).toBe(originalId);
  });

  it(".3 GUARDED on an absent name creates the file", async () => {
    const { ctx, fh, provider } = setup();
    const r = await call(ctx, NFSPROC3_CREATE, (w) => {
      w.writeVarOpaque(fh.encode(provider.rootId()));
      w.writeString("fresh.txt");
      w.writeUint32(CREATE_GUARDED);
      writeSattrEmpty(w);
    });
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3_OK);
    expect(readPostOpFh(r)?.length).toBe(20);
    expect(readPostOpAttr(r)?.type).toBe(NF3REG);
    expect(await provider.lookup(provider.rootId(), "fresh.txt")).not.toBeNull();
  });
});

describe("C9  RENAME — additional cases", () => {
  it(".2 cross-directory rename moves the entry", async () => {
    const { ctx, fh, provider } = setup({
      initial: { "src/a.txt": "A", "dst/keep.txt": "K" },
    });
    const root = provider.rootId();
    const srcId = (await provider.lookup(root, "src"))!;
    const dstId = (await provider.lookup(root, "dst"))!;
    const r = await call(ctx, NFSPROC3_RENAME, (w) => {
      w.writeVarOpaque(fh.encode(srcId));
      w.writeString("a.txt");
      w.writeVarOpaque(fh.encode(dstId));
      w.writeString("a.txt");
    });
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3_OK);
    expect(await provider.lookup(srcId, "a.txt")).toBeNull();
    expect(await provider.lookup(dstId, "a.txt")).not.toBeNull();
  });

  it(".3 target exists with matching type → atomic replace", async () => {
    const { ctx, fh, provider } = setup({
      initial: { "a.txt": "A", "b.txt": "B-existing" },
    });
    const r = await call(ctx, NFSPROC3_RENAME, (w) => {
      w.writeVarOpaque(fh.encode(provider.rootId()));
      w.writeString("a.txt");
      w.writeVarOpaque(fh.encode(provider.rootId()));
      w.writeString("b.txt");
    });
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3_OK);
    expect(await provider.lookup(provider.rootId(), "a.txt")).toBeNull();
    const bId = (await provider.lookup(provider.rootId(), "b.txt"))!;
    const read = await provider.read(bId, 0n, 16);
    // The replaced file must now hold A's content.
    expect(new TextDecoder().decode(read?.data ?? new Uint8Array())).toBe("A");
  });

  it(".6 destination dir fileId unknown → STALE", async () => {
    const { ctx, fh, provider } = setup({ initial: { "a.txt": "A" } });
    const r = await call(ctx, NFSPROC3_RENAME, (w) => {
      w.writeVarOpaque(fh.encode(provider.rootId()));
      w.writeString("a.txt");
      w.writeVarOpaque(fh.encode(8888n)); // handle shape valid, fileId unknown
      w.writeString("a.txt");
    });
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3ERR_STALE);
  });
});

describe("C10 SETATTR — additional cases", () => {
  it(".4 sattrguard3 matching ctime → OK", async () => {
    const { ctx, fh, provider } = setup({ initial: { "a.txt": "hi" } });
    const id = (await provider.lookup(provider.rootId(), "a.txt"))!;
    // Read the live ctime through GETATTR so the guard matches byte-for-byte.
    const g = await call(ctx, NFSPROC3_GETATTR, (w) => w.writeVarOpaque(fh.encode(id)));
    skipReplyHeader(g);
    expect(g.readUint32()).toBe(NFS3_OK);
    const before = readFattr3(g);
    // We want the *raw* ctime — readFattr3 swallowed it; re-read.
    const g2 = await call(ctx, NFSPROC3_GETATTR, (w) => w.writeVarOpaque(fh.encode(id)));
    skipReplyHeader(g2);
    g2.readUint32(); // NFS3_OK
    for (let i = 0; i < 15; i++) g2.readUint32(); // skip type..fileId
    g2.readUint32(); // atime.s
    g2.readUint32(); // atime.ns
    g2.readUint32(); // mtime.s
    g2.readUint32(); // mtime.ns
    const ctimeSec = g2.readUint32();
    const ctimeNsec = g2.readUint32();
    expect(before.fileId).toBe(id); // sanity

    const r = await call(ctx, NFSPROC3_SETATTR, (w) => {
      w.writeVarOpaque(fh.encode(id));
      writeSattrMode(w, 0o600);
      w.writeBool(true);
      w.writeUint32(ctimeSec);
      w.writeUint32(ctimeNsec);
    });
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3_OK);
  });
});

describe("C11 READDIR — additional cases", () => {
  it(".4 eof=true when all entries fit in one reply", async () => {
    const { ctx, fh, provider } = setup({ initial: { "a.txt": "1" } });
    const r = await call(ctx, NFSPROC3_READDIR, (w) => {
      w.writeVarOpaque(fh.encode(provider.rootId()));
      w.writeUint64(0n);
      w.writeFixedOpaque(new Uint8Array(8));
      w.writeUint32(8192);
    });
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3_OK);
    readPostOpAttr(r);
    r.readFixedOpaque(8); // cookieverf
    let entries = 0;
    while (r.readBool()) {
      r.readUint64();
      r.readString(256);
      r.readUint64();
      entries++;
    }
    // "." + ".." + a.txt = 3 entries.
    expect(entries).toBe(3);
    expect(r.readBool()).toBe(true); // eof
  });

  it(".5 too-small count returns TOOSMALL instead of a zero-progress reply", async () => {
    const { ctx, fh, provider } = setup({
      initial: { "a.txt": "1", "b.txt": "2", "c.txt": "3", "d.txt": "4" },
    });
    const r = await call(ctx, NFSPROC3_READDIR, (w) => {
      w.writeVarOpaque(fh.encode(provider.rootId()));
      w.writeUint64(0n);
      w.writeFixedOpaque(new Uint8Array(8));
      // Tight budget: not enough room for even one entry after the fixed
      // reply fields, so the server must reject with TOOSMALL instead of
      // returning zero entries and trapping the client at the same cookie.
      w.writeUint32(30);
    });
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3ERR_TOOSMALL);
    expect(readPostOpAttr(r)?.type).toBe(NF3DIR);
  });

  it(".5b honours count with long filenames (byte accounting, not entry count)", async () => {
    const longA = "a".repeat(200);
    const longB = "b".repeat(200);
    const longC = "c".repeat(200);
    const { ctx, fh, provider } = setup({
      initial: { [longA]: "1", [longB]: "2", [longC]: "3" },
    });
    // Pick a count that would accept 5 short entries under the old heuristic
    // (5 * 24 = 120 < 300) but only fits one long-name entry on the wire.
    // 1 long entry ≈ 24 + padded(200) = 228 bytes.
    const count = 500;
    const r = await call(ctx, NFSPROC3_READDIR, (w) => {
      w.writeVarOpaque(fh.encode(provider.rootId()));
      w.writeUint64(0n);
      w.writeFixedOpaque(new Uint8Array(8));
      w.writeUint32(count);
    });
    // The whole wire reply (including the RPC framing) must stay within the
    // client's requested cap — this is the spec's partial-read requirement.
    expect(r.byteLength).toBeLessThanOrEqual(count);
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3_OK);
    readPostOpAttr(r);
    r.readFixedOpaque(8); // cookieverf
    let entries = 0;
    let lastCookie = 0n;
    while (r.readBool()) {
      r.readUint64();
      r.readString(256);
      lastCookie = r.readUint64();
      entries++;
    }
    expect(r.readBool()).toBe(false); // eof=false, budget exhausted
    // We should have stopped before overflowing — never all five entries.
    expect(entries).toBeLessThan(5);
    // Track lastCookie for follow-up calls.
    expect(lastCookie).toBeGreaterThanOrEqual(0n);
  });

  it(".5d resok body never exceeds count (RFC 1813 §3.3.16)", async () => {
    const { ctx, fh, provider } = setup({
      initial: { "a.txt": "1", "b.txt": "2", "c.txt": "3" },
    });
    // Exercise a tight budget that the old (overhead-blind) accountant
    // would have overrun: it would reserve 8 bytes and treat 188-8=180 as
    // available for entries, then prepend post_op_attr(88) + cookieverf(8)
    // + terminator(4) + eof(4) = 104 bytes of unbudgeted overhead.
    const count = 188;
    const r = await call(ctx, NFSPROC3_READDIR, (w) => {
      w.writeVarOpaque(fh.encode(provider.rootId()));
      w.writeUint64(0n);
      w.writeFixedOpaque(new Uint8Array(8));
      w.writeUint32(count);
    });
    skipReplyHeader(r);
    const status = r.readUint32();
    if (status === NFS3_OK) {
      // Measure the resok body (everything after nfsstat3) and confirm it
      // stays within count.
      const resokStart = r.position;
      readPostOpAttr(r);
      r.readFixedOpaque(8); // cookieverf
      while (r.readBool()) {
        r.readUint64(); // fileid
        r.readString(256);
        r.readUint64(); // cookie
      }
      r.readBool(); // eof
      const resokBytes = r.position - resokStart;
      expect(resokBytes).toBeLessThanOrEqual(count);
    } else {
      expect(status).toBe(NFS3ERR_TOOSMALL);
    }
  });

  it(".5c returns TOOSMALL for long filenames when count cannot fit one entry", async () => {
    const longName = "z".repeat(200);
    const { ctx, fh, provider } = setup({ initial: { [longName]: "1" } });
    const seed = await call(ctx, NFSPROC3_READDIR, (w) => {
      w.writeVarOpaque(fh.encode(provider.rootId()));
      w.writeUint64(0n);
      w.writeFixedOpaque(new Uint8Array(8));
      // Big enough to clear resok overhead (104) + at least one short entry.
      w.writeUint32(150);
    });
    skipReplyHeader(seed);
    expect(seed.readUint32()).toBe(NFS3_OK);
    readPostOpAttr(seed);
    const verifier = seed.readFixedOpaque(8);

    const r = await call(ctx, NFSPROC3_READDIR, (w) => {
      w.writeVarOpaque(fh.encode(provider.rootId()));
      w.writeUint64(2n); // skip "." and ".."; first real entry is the long name
      w.writeFixedOpaque(verifier);
      w.writeUint32(220);
    });
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3ERR_TOOSMALL);
    expect(readPostOpAttr(r)?.type).toBe(NF3DIR);
  });
});

describe("C14 SYMLINK — additional cases", () => {
  it(".3 SYMLINK with unrecognised parent handle → STALE", async () => {
    const { ctx, fh } = setup();
    const r = await call(ctx, NFSPROC3_SYMLINK, (w) => {
      w.writeVarOpaque(fh.encode(9999n));
      w.writeString("link");
      writeSattrEmpty(w);
      w.writeString("target");
    });
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3ERR_STALE);
  });

  it(".4 large nfspath3 target round-trips beyond 4096 bytes", async () => {
    const { ctx, fh, provider } = setup();
    const target = `../${"a".repeat(5000)}`;
    const create = await call(ctx, NFSPROC3_SYMLINK, (w) => {
      w.writeVarOpaque(fh.encode(provider.rootId()));
      w.writeString("long-link");
      writeSattrEmpty(w);
      w.writeString(target);
    });
    skipReplyHeader(create);
    expect(create.readUint32()).toBe(NFS3_OK);
    const handle = readPostOpFh(create)!;
    readPostOpAttr(create);
    readWccData(create);

    const read = await call(ctx, NFSPROC3_READLINK, (w) => {
      w.writeVarOpaque(handle);
    });
    skipReplyHeader(read);
    expect(read.readUint32()).toBe(NFS3_OK);
    readPostOpAttr(read);
    expect(read.readString()).toBe(target);
  });
});

describe("C16 LINK / MKNOD malformed args", () => {
  it("LINK truncated args bubble as XdrError so RPC can surface GARBAGE_ARGS", async () => {
    const { ctx } = setup();
    await expect(
      call(ctx, NFSPROC3_LINK, (w) => {
        w.writeVarOpaque(new Uint8Array(20));
      }),
    ).rejects.toBeInstanceOf(XdrError);
  });

  it("MKNOD truncated args bubble as XdrError so RPC can surface GARBAGE_ARGS", async () => {
    const { ctx, fh, provider } = setup();
    await expect(
      call(ctx, NFSPROC3_MKNOD, (w) => {
        w.writeVarOpaque(fh.encode(provider.rootId()));
        w.writeString("fifo");
        // omit the discriminated mknoddata3 body
      }),
    ).rejects.toBeInstanceOf(XdrError);
  });
});

describe("C14 READLINK — stale and fault handling", () => {
  it("stale current-generation handle → STALE", async () => {
    const { ctx, fh } = setup();
    const r = await call(ctx, NFSPROC3_READLINK, (w) => {
      w.writeVarOpaque(fh.encode(9999n));
    });
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3ERR_STALE);
    expect(readPostOpAttr(r)).toBeNull();
  });
});

describe("Diropargs parent handle typing", () => {
  it("LOOKUP with a regular-file parent → NOTDIR", async () => {
    const { ctx, fh, provider } = setup({ initial: { "a.txt": "x" } });
    const fileId = (await provider.lookup(provider.rootId(), "a.txt"))!;
    const r = await call(ctx, NFSPROC3_LOOKUP, (w) => {
      w.writeVarOpaque(fh.encode(fileId));
      w.writeString("child");
    });
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3ERR_NOTDIR);
  });

  it("CREATE with a regular-file parent → NOTDIR", async () => {
    const { ctx, fh, provider } = setup({ initial: { "a.txt": "x" } });
    const fileId = (await provider.lookup(provider.rootId(), "a.txt"))!;
    const r = await call(ctx, NFSPROC3_CREATE, (w) => {
      w.writeVarOpaque(fh.encode(fileId));
      w.writeString("child.txt");
      w.writeUint32(CREATE_UNCHECKED);
      writeSattrEmpty(w);
    });
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3ERR_NOTDIR);
  });

  it("MKDIR with a regular-file parent → NOTDIR", async () => {
    const { ctx, fh, provider } = setup({ initial: { "a.txt": "x" } });
    const fileId = (await provider.lookup(provider.rootId(), "a.txt"))!;
    const r = await call(ctx, NFSPROC3_MKDIR, (w) => {
      w.writeVarOpaque(fh.encode(fileId));
      w.writeString("sub");
      writeSattrEmpty(w);
    });
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3ERR_NOTDIR);
  });

  it("SYMLINK with a regular-file parent → NOTDIR", async () => {
    const { ctx, fh, provider } = setup({ initial: { "a.txt": "x" } });
    const fileId = (await provider.lookup(provider.rootId(), "a.txt"))!;
    const r = await call(ctx, NFSPROC3_SYMLINK, (w) => {
      w.writeVarOpaque(fh.encode(fileId));
      w.writeString("link");
      writeSattrEmpty(w);
      w.writeString("target");
    });
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3ERR_NOTDIR);
  });

  it("REMOVE with a regular-file parent → NOTDIR", async () => {
    const { ctx, fh, provider } = setup({ initial: { "a.txt": "x" } });
    const fileId = (await provider.lookup(provider.rootId(), "a.txt"))!;
    const r = await call(ctx, NFSPROC3_REMOVE, (w) => {
      w.writeVarOpaque(fh.encode(fileId));
      w.writeString("child.txt");
    });
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3ERR_NOTDIR);
  });

  it("RENAME with a regular-file parent → NOTDIR", async () => {
    const { ctx, fh, provider } = setup({ initial: { "a.txt": "x", "b.txt": "y" } });
    const fileId = (await provider.lookup(provider.rootId(), "a.txt"))!;
    const r = await call(ctx, NFSPROC3_RENAME, (w) => {
      w.writeVarOpaque(fh.encode(fileId));
      w.writeString("ignored");
      w.writeVarOpaque(fh.encode(provider.rootId()));
      w.writeString("b.txt");
    });
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3ERR_NOTDIR);
  });
});

describe("C8  REMOVE / RMDIR — type enforcement", () => {
  it(".6 REMOVE of a directory → ISDIR", async () => {
    const { ctx, fh, provider } = setup({ initial: { "d/keep": "k" } });
    const r = await call(ctx, NFSPROC3_REMOVE, (w) => {
      w.writeVarOpaque(fh.encode(provider.rootId()));
      w.writeString("d");
    });
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3ERR_ISDIR);
    expect(await provider.lookup(provider.rootId(), "d")).not.toBeNull();
  });

  it(".5 RMDIR of a regular file → NOTDIR", async () => {
    const { ctx, fh, provider } = setup({ initial: { "a.txt": "x" } });
    const r = await call(ctx, NFSPROC3_RMDIR, (w) => {
      w.writeVarOpaque(fh.encode(provider.rootId()));
      w.writeString("a.txt");
    });
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3ERR_NOTDIR);
    expect(await provider.lookup(provider.rootId(), "a.txt")).not.toBeNull();
  });

  it("RMDIR of empty dir succeeds", async () => {
    const { ctx, fh, provider } = setup();
    await provider.mkdir(provider.rootId(), "empty", {});
    const r = await call(ctx, NFSPROC3_RMDIR, (w) => {
      w.writeVarOpaque(fh.encode(provider.rootId()));
      w.writeString("empty");
    });
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3_OK);
    expect(await provider.lookup(provider.rootId(), "empty")).toBeNull();
  });
});

// ============================================================================
// Provider fault paths — G2.4: backend throws → procedure-shaped SERVERFAULT.
// ============================================================================

describe("Provider faults → SERVERFAULT", () => {
  it("GETATTR: provider throws → SERVERFAULT, status-only reply", async () => {
    const base = new MemoryProvider({ initial: { "a.txt": "x" } });
    const id = (await base.lookup(base.rootId(), "a.txt"))!;
    const failing: MemoryProvider["getattr"] = async () => {
      throw new Error("backend down");
    };
    const provider = wrapProvider(base, "getattr", failing);
    const fh = makeFileHandleCodec(provider.serverId);
    const ctx: NfsContext = { provider, fileHandle: fh, writeCache: new WriteCache() };
    const r = await call(ctx, NFSPROC3_GETATTR, (w) => w.writeVarOpaque(fh.encode(id)));
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3ERR_SERVERFAULT);
    // No further payload on the failure path for GETATTR.
  });

  it("READ: provider.read throws → SERVERFAULT + post_op_attr", async () => {
    const base = new MemoryProvider({ initial: { "a.txt": "hello" } });
    const id = (await base.lookup(base.rootId(), "a.txt"))!;
    const failing: MemoryProvider["read"] = async () => {
      throw new Error("read failed");
    };
    const provider = wrapProvider(base, "read", failing);
    const fh = makeFileHandleCodec(provider.serverId);
    const ctx: NfsContext = { provider, fileHandle: fh, writeCache: new WriteCache() };
    const r = await call(ctx, NFSPROC3_READ, (w) => {
      w.writeVarOpaque(fh.encode(id));
      w.writeUint64(0n);
      w.writeUint32(5);
    });
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3ERR_SERVERFAULT);
    // post_op_attr: the pre-call getattr succeeded, so attrs are present.
    const attrs = readPostOpAttr(r);
    expect(attrs?.type).toBe(NF3REG);
    expect(attrs?.size).toBe(5n);
  });

  it("READ: provider.getattr throws → SERVERFAULT + post_op_attr(null)", async () => {
    const base = new MemoryProvider({ initial: { "a.txt": "x" } });
    const id = (await base.lookup(base.rootId(), "a.txt"))!;
    const failing: MemoryProvider["getattr"] = async () => {
      throw new Error("stat down");
    };
    const provider = wrapProvider(base, "getattr", failing);
    const fh = makeFileHandleCodec(provider.serverId);
    const ctx: NfsContext = { provider, fileHandle: fh, writeCache: new WriteCache() };
    const r = await call(ctx, NFSPROC3_READ, (w) => {
      w.writeVarOpaque(fh.encode(id));
      w.writeUint64(0n);
      w.writeUint32(1);
    });
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3ERR_SERVERFAULT);
    expect(readPostOpAttr(r)).toBeNull();
  });

  it("LOOKUP: provider.getattr(dir) throws → SERVERFAULT + post_op_attr(null)", async () => {
    const base = new MemoryProvider({ initial: { "a.txt": "x" } });
    const failing: MemoryProvider["getattr"] = async () => {
      throw new Error("stat down");
    };
    const provider = wrapProvider(base, "getattr", failing);
    const fh = makeFileHandleCodec(provider.serverId);
    const ctx: NfsContext = { provider, fileHandle: fh, writeCache: new WriteCache() };
    const r = await call(ctx, NFSPROC3_LOOKUP, (w) => {
      w.writeVarOpaque(fh.encode(base.rootId()));
      w.writeString("a.txt");
    });
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3ERR_SERVERFAULT);
    expect(readPostOpAttr(r)).toBeNull();
  });

  it("LOOKUP: provider.lookup throws → SERVERFAULT + post_op_attr(dir)", async () => {
    const base = new MemoryProvider({ initial: { "a.txt": "x" } });
    const failing: MemoryProvider["lookup"] = async () => {
      throw new Error("lookup failed");
    };
    const provider = wrapProvider(base, "lookup", failing);
    const fh = makeFileHandleCodec(provider.serverId);
    const ctx: NfsContext = { provider, fileHandle: fh, writeCache: new WriteCache() };
    const r = await call(ctx, NFSPROC3_LOOKUP, (w) => {
      w.writeVarOpaque(fh.encode(base.rootId()));
      w.writeString("a.txt");
    });
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3ERR_SERVERFAULT);
    const dirAttrs = readPostOpAttr(r);
    expect(dirAttrs?.type).toBe(NF3DIR);
  });
});

describe("C9  RENAME — type-conflict cases", () => {
  it(".4a dir over existing file → EXIST (file is preserved)", async () => {
    const { ctx, fh, provider } = setup({ initial: { "file.txt": "F" } });
    await provider.mkdir(provider.rootId(), "dir", {});
    const r = await call(ctx, NFSPROC3_RENAME, (w) => {
      w.writeVarOpaque(fh.encode(provider.rootId()));
      w.writeString("dir");
      w.writeVarOpaque(fh.encode(provider.rootId()));
      w.writeString("file.txt");
    });
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3ERR_EXIST);
    // Source dir and target file both still present.
    expect(await provider.lookup(provider.rootId(), "dir")).not.toBeNull();
    const fileId = await provider.lookup(provider.rootId(), "file.txt");
    expect(fileId).not.toBeNull();
    const fileAttrs = await provider.getattr(fileId!);
    expect(fileAttrs?.type).toBe("regular");
  });

  it(".4b file over existing dir → EXIST (dir preserved)", async () => {
    const { ctx, fh, provider } = setup({ initial: { "file.txt": "F", "dir/inside": "I" } });
    const r = await call(ctx, NFSPROC3_RENAME, (w) => {
      w.writeVarOpaque(fh.encode(provider.rootId()));
      w.writeString("file.txt");
      w.writeVarOpaque(fh.encode(provider.rootId()));
      w.writeString("dir");
    });
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3ERR_EXIST);
    expect(await provider.lookup(provider.rootId(), "file.txt")).not.toBeNull();
    expect(await provider.lookup(provider.rootId(), "dir")).not.toBeNull();
  });

  it(".4c dir over non-empty dir → NOTEMPTY", async () => {
    const { ctx, fh, provider } = setup({ initial: { "b/child": "c" } });
    await provider.mkdir(provider.rootId(), "a", {});
    const r = await call(ctx, NFSPROC3_RENAME, (w) => {
      w.writeVarOpaque(fh.encode(provider.rootId()));
      w.writeString("a");
      w.writeVarOpaque(fh.encode(provider.rootId()));
      w.writeString("b");
    });
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3ERR_NOTEMPTY);
    expect(await provider.lookup(provider.rootId(), "a")).not.toBeNull();
    expect(await provider.lookup(provider.rootId(), "b")).not.toBeNull();
  });

  it("dir over empty dir succeeds (atomic replace)", async () => {
    const { ctx, fh, provider } = setup();
    await provider.mkdir(provider.rootId(), "src", {});
    await provider.mkdir(provider.rootId(), "dst", {});
    const r = await call(ctx, NFSPROC3_RENAME, (w) => {
      w.writeVarOpaque(fh.encode(provider.rootId()));
      w.writeString("src");
      w.writeVarOpaque(fh.encode(provider.rootId()));
      w.writeString("dst");
    });
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3_OK);
    expect(await provider.lookup(provider.rootId(), "src")).toBeNull();
    expect(await provider.lookup(provider.rootId(), "dst")).not.toBeNull();
  });

  it("child getattr fault during type check → SERVERFAULT", async () => {
    const base = new MemoryProvider();
    await base.mkdir(base.rootId(), "sub", {});
    const subId = (await base.lookup(base.rootId(), "sub"))!;
    const failing: MemoryProvider["getattr"] = async function (id) {
      if (id === subId) throw new Error("stat failed");
      return base.getattr(id);
    };
    const provider = wrapProvider(base, "getattr", failing);
    const fh = makeFileHandleCodec(provider.serverId);
    const ctx: NfsContext = { provider, fileHandle: fh, writeCache: new WriteCache() };
    const r = await call(ctx, NFSPROC3_REMOVE, (w) => {
      w.writeVarOpaque(fh.encode(provider.rootId()));
      w.writeString("sub");
    });
    skipReplyHeader(r);
    expect(r.readUint32()).toBe(NFS3ERR_SERVERFAULT);
    const wcc = readWccData(r);
    expect(wcc.pre).not.toBeNull();
    expect(wcc.post?.type).toBe(NF3DIR);
  });
});
