/**
 * Acceptance — MKDIR + RMDIR + RENAME (RFC 1813 §3.3.9, §3.3.13, §3.3.14).
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  NF3DIR,
  NFS3_OK,
  NFS3ERR_EXIST,
  NFS3ERR_NOENT,
  NFS3ERR_NOTDIR,
  NFS3ERR_NOTEMPTY,
  STABLE_UNSTABLE,
} from "../../src/nfs/types.ts";
import { type TestEnv, startTestServer } from "../helpers/server.ts";

describe("Acceptance — MKDIR + RMDIR + RENAME", () => {
  let env: TestEnv;

  beforeEach(async () => {
    env = await startTestServer({
      provider: {
        initial: {
          "src/a.txt": "A",
          "src/keep.txt": "K",
          "dst/keep.txt": "K2",
          "top.txt": "T",
        },
      },
    });
  });

  afterEach(async () => {
    await env.cleanup();
  });

  it("MKDIR creates a new directory and the handle is usable", async () => {
    const r = await env.client.mkdir(env.rootFh, "newdir");
    expect(r.status).toBe(NFS3_OK);
    expect(r.attrs?.type).toBe(NF3DIR);
    const inside = await env.client.lookup(r.fileHandle!, ".");
    expect(inside.status).toBe(NFS3_OK);
  });

  it("MKDIR of an existing name returns EXIST", async () => {
    const r = await env.client.mkdir(env.rootFh, "src");
    expect(r.status).toBe(NFS3ERR_EXIST);
  });

  it("RMDIR of an empty dir succeeds, of a non-empty dir returns NOTEMPTY", async () => {
    const mk = await env.client.mkdir(env.rootFh, "empty");
    expect(mk.status).toBe(NFS3_OK);
    const ok = await env.client.rmdir(env.rootFh, "empty");
    expect(ok.status).toBe(NFS3_OK);

    const ne = await env.client.rmdir(env.rootFh, "src");
    expect(ne.status).toBe(NFS3ERR_NOTEMPTY);
  });

  it("RMDIR of a regular file returns NOTDIR (REMOVE is the file-targeted procedure)", async () => {
    const r = await env.client.rmdir(env.rootFh, "top.txt");
    expect(r.status).toBe(NFS3ERR_NOTDIR);
    const lookup = await env.client.lookup(env.rootFh, "top.txt");
    expect(lookup.status).toBe(NFS3_OK);
  });

  it("RENAME within the same directory moves an entry", async () => {
    const r = await env.client.rename(env.rootFh, "top.txt", env.rootFh, "top-renamed.txt");
    expect(r.status).toBe(NFS3_OK);
    expect((await env.client.lookup(env.rootFh, "top.txt")).status).toBe(NFS3ERR_NOENT);
    expect((await env.client.lookup(env.rootFh, "top-renamed.txt")).status).toBe(NFS3_OK);
  });

  it("RENAME across directories carries the entry over", async () => {
    const src = (await env.client.lookup(env.rootFh, "src")).fileHandle!;
    const dst = (await env.client.lookup(env.rootFh, "dst")).fileHandle!;
    const r = await env.client.rename(src, "a.txt", dst, "a.txt");
    expect(r.status).toBe(NFS3_OK);
    expect((await env.client.lookup(src, "a.txt")).status).toBe(NFS3ERR_NOENT);
    expect((await env.client.lookup(dst, "a.txt")).status).toBe(NFS3_OK);
  });

  it("RENAME onto an existing target replaces it atomically", async () => {
    const src = (await env.client.lookup(env.rootFh, "src")).fileHandle!;
    const dst = (await env.client.lookup(env.rootFh, "dst")).fileHandle!;
    const r = await env.client.rename(src, "a.txt", dst, "keep.txt");
    expect(r.status).toBe(NFS3_OK);
    // dst/keep.txt now contains src/a.txt's content.
    const replaced = await env.client.lookup(dst, "keep.txt");
    expect(replaced.status).toBe(NFS3_OK);
    const fh = replaced.fileHandle!;
    const read = await env.client.read(fh, 0n, 16);
    expect(read.data && new TextDecoder().decode(read.data)).toBe("A");
  });

  it("RENAME of a missing source returns NOENT", async () => {
    const r = await env.client.rename(env.rootFh, "nope.txt", env.rootFh, "destination.txt");
    expect(r.status).toBe(NFS3ERR_NOENT);
  });

  it("RENAME populates wcc_data for both source and destination directories", async () => {
    const src = (await env.client.lookup(env.rootFh, "src")).fileHandle!;
    const dst = (await env.client.lookup(env.rootFh, "dst")).fileHandle!;
    const r = await env.client.rename(src, "keep.txt", dst, "keep-from-src.txt");
    expect(r.status).toBe(NFS3_OK);
    expect(r.fromWcc.post?.type).toBe(NF3DIR);
    expect(r.toWcc.post?.type).toBe(NF3DIR);
  });

  it("RENAME flushes buffered UNSTABLE writes before promoting the source", async () => {
    // Models the editor atomic-save pattern: write bytes UNSTABLE to a temp,
    // rename over the final name, then look at the final file. The bytes
    // must have been drained through the provider before rename — without
    // that, the promoted file would observe the pre-write (empty) base.
    const fh = (await env.client.lookup(env.rootFh, "top.txt")).fileHandle!;
    const payload = new TextEncoder().encode("fresh-bytes");
    const w = await env.client.write(fh, 0n, payload, STABLE_UNSTABLE);
    expect(w.status).toBe(NFS3_OK);
    expect(w.committed).toBe(STABLE_UNSTABLE);

    const r = await env.client.rename(env.rootFh, "top.txt", env.rootFh, "top-final.txt");
    expect(r.status).toBe(NFS3_OK);

    // Inspect the provider's own view (no NFS READ, which would drain on
    // its own) so we're asserting the drain happened at rename time.
    const rootId = env.provider.rootId();
    const childId = await env.provider.lookup(rootId, "top-final.txt");
    expect(childId).not.toBeNull();
    const attrs = await env.provider.getattr(childId!);
    expect(attrs?.size).toBe(BigInt(payload.length));
    const direct = await env.provider.read(childId!, 0n, payload.length);
    expect(direct && new TextDecoder().decode(direct.data)).toBe("fresh-bytes");
  });
});
