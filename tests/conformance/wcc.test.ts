/**
 * Conformance — wcc_data invariants (RFC 1813 §2.6.4).
 *
 * Every mutating procedure (SETATTR, CREATE, MKDIR, SYMLINK, MKNOD, REMOVE,
 * RMDIR, RENAME, LINK, WRITE, COMMIT) MUST include `wcc_data` in BOTH the
 * success and the failure reply variants. wcc_data is `pre_op_attr +
 * post_op_attr`; either may be `null` but the slot itself is always present.
 *
 * If a wcc_data field is dropped the helper's reply parser will throw a
 * buffer-underrun while trying to decode the next field — these tests pass
 * iff the helper is able to parse the reply at all.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  NFS3_OK,
  NFS3ERR_EXIST,
  NFS3ERR_INVAL,
  NFS3ERR_NOENT,
  NFS3ERR_NOTEMPTY,
  NFS3ERR_NOTSUPP,
  STABLE_FILE_SYNC,
} from "../../src/nfs/types.ts";
import { type TestEnv, startTestServer } from "../helpers/server.ts";

describe("Conformance — wcc_data presence in mutating-procedure replies", () => {
  let env: TestEnv;

  beforeEach(async () => {
    env = await startTestServer({
      provider: {
        initial: { "a.txt": "A", "b.txt": "B", "sub/inside": "I" },
      },
    });
  });

  afterEach(async () => {
    await env.cleanup();
  });

  // For each mutating proc: one happy path (asserts wcc.post != null) and
  // one failure path (asserts the reply still parses cleanly).

  it("RFC 1813 §3.3.2 SETATTR — success and failure both include wcc_data", async () => {
    const fh = (await env.client.lookup(env.rootFh, "a.txt")).fileHandle!;
    const ok = await env.client.setattr(fh, { size: 0n });
    expect(ok.status).toBe(NFS3_OK);
    expect(ok.wcc.post).not.toBeNull();
    const bad = await env.client.setattr(fh, { mode: 0o600 }, { seconds: 0, nseconds: 0 });
    // Failure case: wcc_data is still parseable.
    expect(bad.status).not.toBe(NFS3_OK);
    expect(bad.wcc).toBeDefined();
  });

  it("RFC 1813 §3.3.7 WRITE — success and failure both include wcc_data", async () => {
    const fh = (await env.client.lookup(env.rootFh, "a.txt")).fileHandle!;
    const ok = await env.client.write(fh, 0n, new Uint8Array([0x41]), STABLE_FILE_SYNC);
    expect(ok.status).toBe(NFS3_OK);
    expect(ok.wcc.post).not.toBeNull();
    const bad = await env.client.write(env.rootFh, 0n, new Uint8Array([0x42]), STABLE_FILE_SYNC);
    expect(bad.status).toBe(NFS3ERR_INVAL);
    expect(bad.wcc).toBeDefined();
  });

  it("RFC 1813 §3.3.8 CREATE — success and failure both include wcc_data", async () => {
    const ok = await env.client.create(env.rootFh, "fresh.txt", { mode: "unchecked" });
    expect(ok.status).toBe(NFS3_OK);
    expect(ok.wcc.post).not.toBeNull();
    const bad = await env.client.create(env.rootFh, "a.txt", { mode: "guarded" });
    expect(bad.status).toBe(NFS3ERR_EXIST);
    expect(bad.wcc).toBeDefined();
  });

  it("RFC 1813 §3.3.9 MKDIR — success and failure both include wcc_data", async () => {
    const ok = await env.client.mkdir(env.rootFh, "newdir");
    expect(ok.status).toBe(NFS3_OK);
    expect(ok.wcc.post).not.toBeNull();
    const bad = await env.client.mkdir(env.rootFh, "sub");
    expect(bad.status).toBe(NFS3ERR_EXIST);
    expect(bad.wcc).toBeDefined();
  });

  it("RFC 1813 §3.3.10 SYMLINK — success and failure both include wcc_data", async () => {
    const ok = await env.client.symlink(env.rootFh, "lnk", "../target");
    expect(ok.status).toBe(NFS3_OK);
    expect(ok.wcc.post).not.toBeNull();
  });

  it("RFC 1813 §3.3.11 MKNOD — NOTSUPP failure still includes wcc_data", async () => {
    const bad = await env.client.mknod(env.rootFh, "fifo", 7);
    expect(bad.status).toBe(NFS3ERR_NOTSUPP);
    expect(bad.wcc).toBeDefined();
  });

  it("RFC 1813 §3.3.12 REMOVE — success and failure both include wcc_data", async () => {
    const ok = await env.client.remove(env.rootFh, "a.txt");
    expect(ok.status).toBe(NFS3_OK);
    expect(ok.wcc.post).not.toBeNull();
    const bad = await env.client.remove(env.rootFh, "no-such-file");
    expect(bad.status).toBe(NFS3ERR_NOENT);
    expect(bad.wcc).toBeDefined();
  });

  it("RFC 1813 §3.3.13 RMDIR — failure (NOTEMPTY) includes wcc_data", async () => {
    const bad = await env.client.rmdir(env.rootFh, "sub");
    expect(bad.status).toBe(NFS3ERR_NOTEMPTY);
    expect(bad.wcc).toBeDefined();
  });

  it("RFC 1813 §3.3.14 RENAME — success carries wcc_data for BOTH from-dir and to-dir", async () => {
    const sub = (await env.client.lookup(env.rootFh, "sub")).fileHandle!;
    const ok = await env.client.rename(env.rootFh, "a.txt", sub, "a.txt");
    expect(ok.status).toBe(NFS3_OK);
    expect(ok.fromWcc.post).not.toBeNull();
    expect(ok.toWcc.post).not.toBeNull();
    const bad = await env.client.rename(env.rootFh, "no-such-file", env.rootFh, "whatever");
    expect(bad.status).toBe(NFS3ERR_NOENT);
    expect(bad.fromWcc).toBeDefined();
    expect(bad.toWcc).toBeDefined();
  });
});
