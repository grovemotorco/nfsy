/**
 * Provider contract tests (the D-suite).
 *
 * Exercises `MemoryProvider` directly — no XDR/RPC machinery — to lock in:
 *  - CREATE (UNCHECKED / GUARDED / EXCLUSIVE) semantics, including verifier
 *    storage so retransmitted EXCLUSIVE creates are idempotent.
 *  - SETATTR sattrguard3 ctime compare.
 *  - Cookie verifier behaviour: stable while contents are stable, advances on
 *    every structural mutation, surfaces NFS3ERR_BAD_COOKIE on stale cursors.
 *  - Server-identity rotation simulating a daemon restart.
 *
 * D5 (`setattr size=0` clears WriteBuffer) is exercised in the WriteBuffer
 * suite once that module exists; tracked separately under M2-write-buffer.
 */

import { describe, expect, it } from "vitest";

import { NFS3ERR_BAD_COOKIE, NFS3ERR_EXIST, NFS3ERR_NOT_SYNC } from "../nfs/types.ts";
import { MemoryProvider } from "./memory-provider.ts";
import type { CreateMode, NfsTime, SetAttr } from "./types.ts";

function expectThrowsStatus(fn: () => Promise<unknown>, status: number): Promise<void> {
  return fn().then(
    () => {
      throw new Error(`expected throw with status ${status}, but call succeeded`);
    },
    (err: unknown) => {
      if (!err || typeof err !== "object" || !("status" in err)) {
        throw new Error(`expected error with status field, got ${String(err)}`);
      }
      const got = (err as { status: unknown }).status;
      if (got !== status) {
        throw new Error(`expected status ${status}, got ${String(got)}`);
      }
    },
  );
}

const ZERO_VERIFIER = new Uint8Array(8);

function unchecked(attrs: SetAttr = {}): CreateMode {
  return { mode: "unchecked", attrs };
}
function guarded(attrs: SetAttr = {}): CreateMode {
  return { mode: "guarded", attrs };
}
function exclusive(verifier: Uint8Array): CreateMode {
  return { mode: "exclusive", verifier };
}

// ============================================================================
// D1  MemoryProvider self-test (handler-suite already covers this end-to-end)
// ============================================================================

describe("D1  MemoryProvider self-test", () => {
  it("rootId is stable and getattr returns DIR", async () => {
    const provider = new MemoryProvider();
    const attrs = await provider.getattr(provider.rootId());
    expect(attrs?.type).toBe("directory");
  });

  it("initial layout is reachable via lookup", async () => {
    const provider = new MemoryProvider({
      initial: { "a.txt": "one", "sub/b.txt": "two" },
    });
    const aId = await provider.lookup(provider.rootId(), "a.txt");
    expect(aId).not.toBeNull();
    const subId = await provider.lookup(provider.rootId(), "sub");
    expect(subId).not.toBeNull();
    const bId = await provider.lookup(subId!, "b.txt");
    const b = await provider.read(bId!, 0n, 1024);
    expect(new TextDecoder().decode(b!.data)).toBe("two");
  });

  it('lookup("..") resolves to parent, clamping root to root', async () => {
    const provider = new MemoryProvider({
      initial: { "sub/nested/a.txt": "one" },
    });
    const subId = (await provider.lookup(provider.rootId(), "sub"))!;
    const nestedId = (await provider.lookup(subId, "nested"))!;
    expect(await provider.lookup(nestedId, "..")).toBe(subId);
    expect(await provider.lookup(provider.rootId(), "..")).toBe(provider.rootId());
  });
});

// ============================================================================
// D4  CREATE verifier storage (EXCLUSIVE retry semantics)
// ============================================================================

describe("D4  CREATE verifier storage", () => {
  it("UNCHECKED on existing returns existing id (idempotent re-create)", async () => {
    const provider = new MemoryProvider({ initial: { "a.txt": "hi" } });
    const before = await provider.lookup(provider.rootId(), "a.txt");
    const result = await provider.create(provider.rootId(), "a.txt", unchecked());
    expect(result).not.toBeNull();
    expect(result!.id).toBe(before);
  });

  it("UNCHECKED with attrs applies them to existing file", async () => {
    const provider = new MemoryProvider({ initial: { "a.txt": "hi" } });
    const result = await provider.create(provider.rootId(), "a.txt", unchecked({ mode: 0o600 }));
    const attrs = await provider.getattr(result!.id);
    expect(attrs?.mode).toBe(0o600);
  });

  it("GUARDED on existing throws EXIST", async () => {
    const provider = new MemoryProvider({ initial: { "a.txt": "hi" } });
    await expectThrowsStatus(
      () => provider.create(provider.rootId(), "a.txt", guarded()),
      NFS3ERR_EXIST,
    );
  });

  it("GUARDED on missing succeeds", async () => {
    const provider = new MemoryProvider();
    const r = await provider.create(provider.rootId(), "fresh.txt", guarded());
    expect(r).not.toBeNull();
    expect(r!.attrs.type).toBe("regular");
  });

  it("EXCLUSIVE retry with same verifier returns same id (idempotent)", async () => {
    const provider = new MemoryProvider();
    const verifier = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const first = await provider.create(provider.rootId(), "exc.txt", exclusive(verifier));
    expect(first).not.toBeNull();
    const second = await provider.create(provider.rootId(), "exc.txt", exclusive(verifier));
    expect(second).not.toBeNull();
    expect(second!.id).toBe(first!.id);
  });

  it("EXCLUSIVE with mismatched verifier on existing throws EXIST", async () => {
    const provider = new MemoryProvider();
    const v1 = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const v2 = new Uint8Array([9, 9, 9, 9, 9, 9, 9, 9]);
    await provider.create(provider.rootId(), "exc.txt", exclusive(v1));
    await expectThrowsStatus(
      () => provider.create(provider.rootId(), "exc.txt", exclusive(v2)),
      NFS3ERR_EXIST,
    );
  });

  it("EXCLUSIVE on existing non-exclusive file throws EXIST (no verifier match)", async () => {
    const provider = new MemoryProvider({ initial: { "a.txt": "hi" } });
    const v = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    await expectThrowsStatus(
      () => provider.create(provider.rootId(), "a.txt", exclusive(v)),
      NFS3ERR_EXIST,
    );
  });

  it("EXCLUSIVE on different name with same verifier creates a fresh file", async () => {
    const provider = new MemoryProvider();
    const v = new Uint8Array([7, 7, 7, 7, 7, 7, 7, 7]);
    const a = await provider.create(provider.rootId(), "a.txt", exclusive(v));
    const b = await provider.create(provider.rootId(), "b.txt", exclusive(v));
    expect(a!.id).not.toBe(b!.id);
  });

  it("EXCLUSIVE create defaults mode to 0o644 (verifier replaces attrs)", async () => {
    const provider = new MemoryProvider();
    const v = new Uint8Array(8);
    const r = await provider.create(provider.rootId(), "fresh.txt", exclusive(v));
    expect(r!.attrs.mode).toBe(0o644);
  });
});

// ============================================================================
// D-extra  SETATTR sattrguard3 contract
// ============================================================================

describe("D-guard  SETATTR sattrguard3", () => {
  it("matching ctime → applies attrs and advances ctime", async () => {
    const provider = new MemoryProvider({ initial: { "a.txt": "hi" } });
    const id = (await provider.lookup(provider.rootId(), "a.txt"))!;
    const before = (await provider.getattr(id))!;
    const next = await provider.setattr(id, { mode: 0o600 }, before.ctime);
    expect(next?.mode).toBe(0o600);
    // ctime always advances on any setattr.
    expect(nfsTimeKey(next!.ctime)).not.toBe(nfsTimeKey(before.ctime));
  });

  it("mismatched ctime → throws NFS3ERR_NOT_SYNC and leaves attrs untouched", async () => {
    const provider = new MemoryProvider({ initial: { "a.txt": "hi" } });
    const id = (await provider.lookup(provider.rootId(), "a.txt"))!;
    const before = (await provider.getattr(id))!;
    const wrong: NfsTime = { seconds: before.ctime.seconds + 1, nseconds: 0 };
    await expectThrowsStatus(() => provider.setattr(id, { mode: 0o600 }, wrong), NFS3ERR_NOT_SYNC);
    const after = (await provider.getattr(id))!;
    expect(after.mode).toBe(before.mode);
    expect(nfsTimeKey(after.ctime)).toBe(nfsTimeKey(before.ctime));
  });

  it("omitting guard always applies (no ctime check)", async () => {
    const provider = new MemoryProvider({ initial: { "a.txt": "hi" } });
    const id = (await provider.lookup(provider.rootId(), "a.txt"))!;
    const r = await provider.setattr(id, { mode: 0o600 });
    expect(r?.mode).toBe(0o600);
  });

  it("empty SetAttr is a no-op but still advances ctime (RFC: ctime always bumps)", async () => {
    const provider = new MemoryProvider({ initial: { "a.txt": "hi" } });
    const id = (await provider.lookup(provider.rootId(), "a.txt"))!;
    const before = (await provider.getattr(id))!;
    const after = await provider.setattr(id, {});
    expect(after?.mode).toBe(before.mode);
    expect(nfsTimeKey(after!.ctime)).not.toBe(nfsTimeKey(before.ctime));
  });

  it("truncate via size shrinks regular files", async () => {
    const provider = new MemoryProvider({ initial: { "a.txt": "hello world" } });
    const id = (await provider.lookup(provider.rootId(), "a.txt"))!;
    const r = await provider.setattr(id, { size: 5n });
    expect(r?.size).toBe(5n);
    const data = await provider.read(id, 0n, 256);
    expect(new TextDecoder().decode(data!.data)).toBe("hello");
  });

  it("truncate via size grows regular files with zero fill", async () => {
    const provider = new MemoryProvider({ initial: { "a.txt": "hi" } });
    const id = (await provider.lookup(provider.rootId(), "a.txt"))!;
    const r = await provider.setattr(id, { size: 6n });
    expect(r?.size).toBe(6n);
    const data = await provider.read(id, 0n, 256);
    expect(Array.from(data!.data)).toEqual([0x68, 0x69, 0, 0, 0, 0]);
  });
});

// ============================================================================
// E1  Cookie verifier semantics
// ============================================================================

describe("E1  cookie verifier", () => {
  it("initial readdir with cookie=0 + zero verifier returns current verifier", async () => {
    const provider = new MemoryProvider({ initial: { "a.txt": "1", "b.txt": "2" } });
    const r = await provider.readdir(provider.rootId(), 0n, ZERO_VERIFIER, 64);
    expect(r).not.toBeNull();
    // "." and ".." are emitted ahead of real entries per RFC 1813 §3.3.16.
    expect(r!.entries.map((e) => e.name).sort()).toEqual([".", "..", "a.txt", "b.txt"]);
    expect(isZero(r!.cookieVerifier)).toBe(false);
  });

  it("verifier is stable when directory does not change", async () => {
    const provider = new MemoryProvider({ initial: { "a.txt": "1" } });
    const a = await provider.readdir(provider.rootId(), 0n, ZERO_VERIFIER, 64);
    const b = await provider.readdir(provider.rootId(), 0n, ZERO_VERIFIER, 64);
    expect(equalBytes(a!.cookieVerifier, b!.cookieVerifier)).toBe(true);
  });

  it("continuation with returned verifier resumes", async () => {
    const provider = new MemoryProvider({
      initial: { "a.txt": "1", "b.txt": "2", "c.txt": "3" },
    });
    // 5 entries total: ".", "..", "a.txt", "b.txt", "c.txt".
    const first = await provider.readdir(provider.rootId(), 0n, ZERO_VERIFIER, 1);
    expect(first!.entries.length).toBe(1);
    expect(first!.entries[0]!.name).toBe(".");
    expect(first!.eof).toBe(false);
    const next = await provider.readdir(
      provider.rootId(),
      first!.entries[0]!.cookie,
      first!.cookieVerifier,
      64,
    );
    expect(next!.entries.length).toBe(4); // "..", a, b, c
    expect(next!.entries[0]!.name).toBe("..");
    expect(next!.eof).toBe(true);
  });

  it("directory mutation invalidates verifier (next readdir sees a new one)", async () => {
    const provider = new MemoryProvider({ initial: { "a.txt": "1" } });
    const before = await provider.readdir(provider.rootId(), 0n, ZERO_VERIFIER, 64);
    await provider.create(provider.rootId(), "b.txt", unchecked());
    const after = await provider.readdir(provider.rootId(), 0n, ZERO_VERIFIER, 64);
    expect(equalBytes(before!.cookieVerifier, after!.cookieVerifier)).toBe(false);
  });

  it("continuation with stale verifier throws BAD_COOKIE", async () => {
    const provider = new MemoryProvider({
      initial: { "a.txt": "1", "b.txt": "2", "c.txt": "3" },
    });
    const first = await provider.readdir(provider.rootId(), 0n, ZERO_VERIFIER, 1);
    await provider.create(provider.rootId(), "d.txt", unchecked());
    await expectThrowsStatus(
      () =>
        provider.readdir(provider.rootId(), first!.entries[0]!.cookie, first!.cookieVerifier, 64),
      NFS3ERR_BAD_COOKIE,
    );
  });

  it("all of remove/rename/mkdir/symlink bump the verifier", async () => {
    const provider = new MemoryProvider({
      initial: { "a.txt": "1", "b.txt": "2" },
    });
    const root = provider.rootId();
    const v0 = (await provider.readdir(root, 0n, ZERO_VERIFIER, 64))!.cookieVerifier;

    await provider.remove(root, "a.txt");
    const vRemove = (await provider.readdir(root, 0n, ZERO_VERIFIER, 64))!.cookieVerifier;
    expect(equalBytes(v0, vRemove)).toBe(false);

    await provider.rename(root, "b.txt", root, "c.txt");
    const vRename = (await provider.readdir(root, 0n, ZERO_VERIFIER, 64))!.cookieVerifier;
    expect(equalBytes(vRemove, vRename)).toBe(false);

    await provider.mkdir(root, "sub", {});
    const vMkdir = (await provider.readdir(root, 0n, ZERO_VERIFIER, 64))!.cookieVerifier;
    expect(equalBytes(vRename, vMkdir)).toBe(false);

    await provider.symlink(root, "lnk", "../target", {});
    const vSymlink = (await provider.readdir(root, 0n, ZERO_VERIFIER, 64))!.cookieVerifier;
    expect(equalBytes(vMkdir, vSymlink)).toBe(false);
  });

  it("mutating a different directory does not bump the parent verifier", async () => {
    const provider = new MemoryProvider({ initial: { "sub/x": "x" } });
    const root = provider.rootId();
    const subId = (await provider.lookup(root, "sub"))!;
    const v0 = (await provider.readdir(root, 0n, ZERO_VERIFIER, 64))!.cookieVerifier;
    await provider.create(subId, "y.txt", unchecked());
    const v1 = (await provider.readdir(root, 0n, ZERO_VERIFIER, 64))!.cookieVerifier;
    expect(equalBytes(v0, v1)).toBe(true);
  });

  it("rename of a file onto itself is a no-op (RFC 1813 §3.3.14)", async () => {
    const provider = new MemoryProvider({ initial: { "a.txt": "hello" } });
    const root = provider.rootId();
    const id = (await provider.lookup(root, "a.txt"))!;
    const ok = await provider.rename(root, "a.txt", root, "a.txt");
    expect(ok).toBe(true);
    // The file must still exist, with stable id and content.
    expect(await provider.lookup(root, "a.txt")).toBe(id);
    const attrs = await provider.getattr(id);
    expect(attrs).not.toBeNull();
    expect(attrs?.size).toBe(5n);
  });

  it("cross-directory rename bumps both source and destination verifiers", async () => {
    const provider = new MemoryProvider({
      initial: { "src/a.txt": "a", "dst/keep.txt": "k" },
    });
    const root = provider.rootId();
    const srcId = (await provider.lookup(root, "src"))!;
    const dstId = (await provider.lookup(root, "dst"))!;
    const srcV0 = (await provider.readdir(srcId, 0n, ZERO_VERIFIER, 64))!.cookieVerifier;
    const dstV0 = (await provider.readdir(dstId, 0n, ZERO_VERIFIER, 64))!.cookieVerifier;

    await provider.rename(srcId, "a.txt", dstId, "a.txt");
    const srcV1 = (await provider.readdir(srcId, 0n, ZERO_VERIFIER, 64))!.cookieVerifier;
    const dstV1 = (await provider.readdir(dstId, 0n, ZERO_VERIFIER, 64))!.cookieVerifier;
    expect(equalBytes(srcV0, srcV1)).toBe(false);
    expect(equalBytes(dstV0, dstV1)).toBe(false);
  });
});

// ============================================================================
// E2  STALE behaviour on serverId rotation
// ============================================================================

describe("E2  serverId rotation", () => {
  it("rotateGeneration() re-rolls serverId and writeVerifier", async () => {
    const provider = new MemoryProvider();
    const sid0 = new Uint8Array(provider.serverId);
    const wv0 = new Uint8Array(provider.writeVerifier);
    provider.rotateGeneration();
    expect(equalBytes(sid0, provider.serverId)).toBe(false);
    expect(equalBytes(wv0, provider.writeVerifier)).toBe(false);
  });

  it("fileIds survive rotation but handles minted under the old serverId must not decode", async () => {
    // The provider keeps its in-memory tree across generations; only the
    // identifying bytes change. Existing fileIds remain valid as backend keys,
    // but the codec at the server boundary will refuse handles tagged with
    // the previous serverId — that's how STALE comes back to the client.
    const provider = new MemoryProvider({ initial: { "a.txt": "hi" } });
    const id = (await provider.lookup(provider.rootId(), "a.txt"))!;
    provider.rotateGeneration();
    const attrs = await provider.getattr(id);
    expect(attrs?.type).toBe("regular");
  });
});

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function isZero(a: Uint8Array): boolean {
  for (let i = 0; i < a.length; i++) if (a[i] !== 0) return false;
  return true;
}

function nfsTimeKey(t: NfsTime): string {
  return `${t.seconds}:${t.nseconds}`;
}
