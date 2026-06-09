/**
 * Acceptance — CREATE + REMOVE (RFC 1813 §3.3.8, §3.3.12).
 *
 * From a client's perspective: "I can create files in three modes
 * (UNCHECKED, GUARDED, EXCLUSIVE), and the server is idempotent on
 * EXCLUSIVE retries with matching verifier."
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  NF3REG,
  NFS3_OK,
  NFS3ERR_EXIST,
  NFS3ERR_ISDIR,
  NFS3ERR_NOENT,
} from "../../src/nfs/types.ts";
import { type TestEnv, startTestServer } from "../helpers/server.ts";

describe("Acceptance — CREATE + REMOVE", () => {
  let env: TestEnv;

  beforeEach(async () => {
    env = await startTestServer({
      provider: { initial: { "existing.txt": "old" } },
    });
  });

  afterEach(async () => {
    await env.cleanup();
  });

  it("CREATE UNCHECKED creates a fresh file", async () => {
    const r = await env.client.create(env.rootFh, "fresh.txt", { mode: "unchecked" });
    expect(r.status).toBe(NFS3_OK);
    expect(r.attrs?.type).toBe(NF3REG);
    expect(r.fileHandle?.length).toBeGreaterThan(0);
  });

  it("CREATE UNCHECKED on an existing name returns the existing handle (no error)", async () => {
    const lookup = await env.client.lookup(env.rootFh, "existing.txt");
    expect(lookup.status).toBe(NFS3_OK);
    const existingFh = lookup.fileHandle!;

    const r = await env.client.create(env.rootFh, "existing.txt", { mode: "unchecked" });
    expect(r.status).toBe(NFS3_OK);
    expect(r.fileHandle).toEqual(existingFh);
  });

  it("CREATE GUARDED on an existing name returns EXIST", async () => {
    const r = await env.client.create(env.rootFh, "existing.txt", { mode: "guarded" });
    expect(r.status).toBe(NFS3ERR_EXIST);
    // Failure shape still includes wcc_data for the parent directory.
    expect(r.wcc.post?.fileId).toBe(env.provider.rootId());
  });

  it("CREATE GUARDED on a fresh name succeeds", async () => {
    const r = await env.client.create(env.rootFh, "gnew.txt", { mode: "guarded" });
    expect(r.status).toBe(NFS3_OK);
    expect(r.attrs?.type).toBe(NF3REG);
  });

  it("CREATE EXCLUSIVE retry with same verifier returns the same file handle", async () => {
    const verifier = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const a = await env.client.create(env.rootFh, "exc.txt", { mode: "exclusive", verifier });
    expect(a.status).toBe(NFS3_OK);
    const b = await env.client.create(env.rootFh, "exc.txt", { mode: "exclusive", verifier });
    expect(b.status).toBe(NFS3_OK);
    expect(b.fileHandle).toEqual(a.fileHandle);
  });

  it("CREATE EXCLUSIVE with a different verifier returns EXIST", async () => {
    const v1 = new Uint8Array([0, 0, 0, 0, 0, 0, 0, 1]);
    const v2 = new Uint8Array([9, 9, 9, 9, 9, 9, 9, 9]);
    const a = await env.client.create(env.rootFh, "exc2.txt", { mode: "exclusive", verifier: v1 });
    expect(a.status).toBe(NFS3_OK);
    const b = await env.client.create(env.rootFh, "exc2.txt", { mode: "exclusive", verifier: v2 });
    expect(b.status).toBe(NFS3ERR_EXIST);
  });

  it("REMOVE deletes an existing file and a follow-up LOOKUP gets NOENT", async () => {
    const r = await env.client.remove(env.rootFh, "existing.txt");
    expect(r.status).toBe(NFS3_OK);
    const after = await env.client.lookup(env.rootFh, "existing.txt");
    expect(after.status).toBe(NFS3ERR_NOENT);
  });

  it("REMOVE of a missing entry returns NOENT", async () => {
    const r = await env.client.remove(env.rootFh, "no-such-file");
    expect(r.status).toBe(NFS3ERR_NOENT);
  });

  it("REMOVE of a directory returns ISDIR (RMDIR is the dir-targeted procedure)", async () => {
    const mk = await env.client.mkdir(env.rootFh, "subdir");
    expect(mk.status).toBe(NFS3_OK);
    const r = await env.client.remove(env.rootFh, "subdir");
    expect(r.status).toBe(NFS3ERR_ISDIR);
    // Subdir is still there.
    const lookup = await env.client.lookup(env.rootFh, "subdir");
    expect(lookup.status).toBe(NFS3_OK);
  });
});
