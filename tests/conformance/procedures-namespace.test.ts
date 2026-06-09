/**
 * Conformance — namespace procedures (RFC 1813 §3.3.3, §3.3.8–§3.3.15).
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  NF3DIR,
  NF3REG,
  NFS3_OK,
  NFS3ERR_ACCES,
  NFS3ERR_EXIST,
  NFS3ERR_INVAL,
  NFS3ERR_ISDIR,
  NFS3ERR_NAMETOOLONG,
  NFS3ERR_NOENT,
  NFS3ERR_NOTDIR,
  NFS3ERR_NOTEMPTY,
  NFS3ERR_NOTSUPP,
} from "../../src/nfs/types.ts";
import { type TestEnv, startTestServer } from "../helpers/server.ts";

describe("Conformance — namespace procedures", () => {
  let env: TestEnv;

  beforeEach(async () => {
    env = await startTestServer({
      provider: {
        initial: {
          "a.txt": "A",
          "b.txt": "B",
          "sub/c.txt": "C",
          "sub/d.txt": "D",
        },
      },
    });
  });

  afterEach(async () => {
    await env.cleanup();
  });

  // ---------------------------------------------------------------------------
  // §3.3.3 LOOKUP
  // ---------------------------------------------------------------------------

  it("RFC 1813 §3.3.3 LOOKUP — empty filename returns NFS3ERR_ACCES", async () => {
    const r = await env.client.lookup(env.rootFh, "");
    expect(r.status).toBe(NFS3ERR_ACCES);
  });

  it('RFC 1813 §3.3.3 LOOKUP — filename containing "/" is NFS3ERR_INVAL', async () => {
    const r = await env.client.lookup(env.rootFh, "a/b");
    expect(r.status).toBe(NFS3ERR_INVAL);
  });

  it("RFC 1813 §3.3.3 LOOKUP — name longer than NAME_MAX is NFS3ERR_NAMETOOLONG", async () => {
    const r = await env.client.lookup(env.rootFh, "x".repeat(256));
    expect(r.status).toBe(NFS3ERR_NAMETOOLONG);
  });

  it("RFC 1813 §3.3.3 LOOKUP — handle of a non-directory returns NFS3ERR_NOTDIR", async () => {
    const fileFh = (await env.client.lookup(env.rootFh, "a.txt")).fileHandle!;
    const r = await env.client.lookup(fileFh, "child.txt");
    expect(r.status).toBe(NFS3ERR_NOTDIR);
  });

  // ---------------------------------------------------------------------------
  // §3.3.8 CREATE
  // ---------------------------------------------------------------------------

  it("RFC 1813 §3.3.8 CREATE — UNCHECKED returns post_op_fh3 + post_op_attr + wcc_data on success", async () => {
    const r = await env.client.create(env.rootFh, "fresh.txt", { mode: "unchecked" });
    expect(r.status).toBe(NFS3_OK);
    expect(r.fileHandle).not.toBeNull();
    expect(r.attrs?.type).toBe(NF3REG);
    expect(r.wcc.post?.type).toBe(NF3DIR);
  });

  it("RFC 1813 §3.3.8 CREATE — GUARDED on existing → NFS3ERR_EXIST + wcc_data", async () => {
    const r = await env.client.create(env.rootFh, "a.txt", { mode: "guarded" });
    expect(r.status).toBe(NFS3ERR_EXIST);
    expect(r.wcc.post?.type).toBe(NF3DIR);
  });

  // ---------------------------------------------------------------------------
  // §3.3.9 MKDIR
  // ---------------------------------------------------------------------------

  it("RFC 1813 §3.3.9 MKDIR — non-directory parent returns NFS3ERR_NOTDIR", async () => {
    const fileFh = (await env.client.lookup(env.rootFh, "a.txt")).fileHandle!;
    const r = await env.client.mkdir(fileFh, "sub");
    expect(r.status).toBe(NFS3ERR_NOTDIR);
  });

  // ---------------------------------------------------------------------------
  // §3.3.10 SYMLINK
  // ---------------------------------------------------------------------------

  it("RFC 1813 §3.3.10 SYMLINK — success returns post_op_fh3 + symlink fattr3 + wcc_data", async () => {
    const r = await env.client.symlink(env.rootFh, "lnk", "../target");
    expect(r.status).toBe(NFS3_OK);
    expect(r.fileHandle).not.toBeNull();
    expect(r.attrs?.type).toBe(5); // NF3LNK
    expect(r.wcc.post?.type).toBe(NF3DIR);
  });

  it("SYMLINK on a provider with features.symlinks=false returns NFS3ERR_NOTSUPP (not STALE)", async () => {
    const off = await startTestServer({
      provider: { features: { symlinks: false }, initial: { "a.txt": "x" } },
    });
    try {
      const r = await off.client.symlink(off.rootFh, "lnk", "../target");
      expect(r.status).toBe(NFS3ERR_NOTSUPP);
      expect(r.fileHandle).toBeNull();
      expect(r.attrs).toBeNull();
      expect(r.wcc).toEqual({ pre: null, post: null });
    } finally {
      await off.cleanup();
    }
  });

  it("READLINK on a provider with features.symlinks=false returns NFS3ERR_NOTSUPP (not STALE)", async () => {
    const off = await startTestServer({
      provider: { features: { symlinks: false }, initial: { "a.txt": "x" } },
    });
    try {
      // Use a syntactically valid but never-minted handle; the opt-out check
      // runs before handle decoding, so the exact bytes don't matter.
      const r = await off.client.readlink(new Uint8Array(32));
      expect(r.status).toBe(NFS3ERR_NOTSUPP);
      expect(r.attrs).toBeNull();
    } finally {
      await off.cleanup();
    }
  });

  // ---------------------------------------------------------------------------
  // §3.3.11 MKNOD — server returns NFS3ERR_NOTSUPP
  // ---------------------------------------------------------------------------

  it("RFC 1813 §3.3.11 MKNOD — NFS3ERR_NOTSUPP, fail body is wcc_data only (no fh, no attrs)", async () => {
    const r = await env.client.mknod(env.rootFh, "fifo", 7);
    expect(r.status).toBe(NFS3ERR_NOTSUPP);
    expect(r.wcc).toEqual({ pre: null, post: null });
  });

  // ---------------------------------------------------------------------------
  // §3.3.12 REMOVE
  // ---------------------------------------------------------------------------

  it("RFC 1813 §3.3.12 REMOVE — directory target returns NFS3ERR_ISDIR (RMDIR is the dir variant)", async () => {
    const r = await env.client.remove(env.rootFh, "sub");
    expect(r.status).toBe(NFS3ERR_ISDIR);
  });

  it("RFC 1813 §3.3.12 REMOVE — missing entry returns NFS3ERR_NOENT", async () => {
    const r = await env.client.remove(env.rootFh, "no-such-thing");
    expect(r.status).toBe(NFS3ERR_NOENT);
  });

  // ---------------------------------------------------------------------------
  // §3.3.13 RMDIR
  // ---------------------------------------------------------------------------

  it("RFC 1813 §3.3.13 RMDIR — non-empty dir returns NFS3ERR_NOTEMPTY", async () => {
    const r = await env.client.rmdir(env.rootFh, "sub");
    expect(r.status).toBe(NFS3ERR_NOTEMPTY);
  });

  it("RFC 1813 §3.3.13 RMDIR — non-directory target returns NFS3ERR_NOTDIR", async () => {
    const r = await env.client.rmdir(env.rootFh, "a.txt");
    expect(r.status).toBe(NFS3ERR_NOTDIR);
  });

  // ---------------------------------------------------------------------------
  // §3.3.14 RENAME
  // ---------------------------------------------------------------------------

  it("RFC 1813 §3.3.14 RENAME — success carries wcc_data for from-dir AND to-dir", async () => {
    const sub = (await env.client.lookup(env.rootFh, "sub")).fileHandle!;
    const r = await env.client.rename(env.rootFh, "a.txt", sub, "a.txt");
    expect(r.status).toBe(NFS3_OK);
    expect(r.fromWcc.post?.type).toBe(NF3DIR);
    expect(r.toWcc.post?.type).toBe(NF3DIR);
  });

  // ---------------------------------------------------------------------------
  // §3.3.15 LINK — server returns NFS3ERR_NOTSUPP
  // ---------------------------------------------------------------------------

  it("RFC 1813 §3.3.15 LINK — NFS3ERR_NOTSUPP, fail body is post_op_attr + wcc_data", async () => {
    const fh = (await env.client.lookup(env.rootFh, "a.txt")).fileHandle!;
    const r = await env.client.link(fh, env.rootFh, "aliased.txt");
    expect(r.status).toBe(NFS3ERR_NOTSUPP);
    expect(r.fileAttrs).toBeNull();
    expect(r.linkdirWcc).toEqual({ pre: null, post: null });
  });
});
