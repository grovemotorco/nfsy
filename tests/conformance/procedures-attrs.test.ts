/**
 * Conformance — attribute procedures (RFC 1813 §3.3.1, §3.3.2, §3.3.4, §3.3.5).
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  ACCESS3_DELETE,
  ACCESS3_EXECUTE,
  ACCESS3_EXTEND,
  ACCESS3_LOOKUP,
  ACCESS3_MODIFY,
  ACCESS3_READ,
  NF3DIR,
  NFS3_OK,
  NFS3ERR_INVAL,
  NFS3ERR_NOT_SYNC,
  NFS3ERR_ROFS,
} from "../../src/nfs/types.ts";
import { type TestEnv, startTestServer } from "../helpers/server.ts";

describe("Conformance — attribute procedures", () => {
  let env: TestEnv;

  beforeEach(async () => {
    env = await startTestServer({ provider: { initial: { "a.txt": "hi" } } });
  });

  afterEach(async () => {
    await env.cleanup();
  });

  // §3.3.1 GETATTR -----------------------------------------------------------

  it("RFC 1813 §3.3.1 GETATTR — success body is fattr3 only (no wcc, no post_op_attr)", async () => {
    const r = await env.client.getattr(env.rootFh);
    expect(r.status).toBe(NFS3_OK);
    expect(r.attrs?.type).toBe(NF3DIR);
    // Confirm no garbage trailers — the helper would have errored if the
    // reader had remaining bytes it tried to interpret as fattr3.
  });

  // §3.3.2 SETATTR -----------------------------------------------------------

  it("RFC 1813 §3.3.2 SETATTR — success returns wcc_data with the post-op size", async () => {
    const fh = (await env.client.lookup(env.rootFh, "a.txt")).fileHandle!;
    const r = await env.client.setattr(fh, { size: 0n });
    expect(r.status).toBe(NFS3_OK);
    expect(r.wcc.post?.size).toBe(0n);
  });

  it("RFC 1813 §3.3.2 SETATTR — sattrguard3 mismatch returns NFS3ERR_NOT_SYNC", async () => {
    const fh = (await env.client.lookup(env.rootFh, "a.txt")).fileHandle!;
    const r = await env.client.setattr(fh, { mode: 0o600 }, { seconds: 0, nseconds: 0 });
    expect(r.status).toBe(NFS3ERR_NOT_SYNC);
  });

  it("RFC 1813 §3.3.2 SETATTR — read-only provider returns NFS3ERR_ROFS", async () => {
    const ro = await startTestServer({
      provider: { initial: { "x.txt": "x" }, capabilities: "read-only" },
    });
    try {
      const fh = (await ro.client.lookup(ro.rootFh, "x.txt")).fileHandle!;
      const r = await ro.client.setattr(fh, { mode: 0o600 });
      expect(r.status).toBe(NFS3ERR_ROFS);
    } finally {
      await ro.cleanup();
    }
  });

  // §3.3.4 ACCESS ------------------------------------------------------------

  it("RFC 1813 §3.3.4 ACCESS — directory: EXECUTE bit is meaningless, masked off", async () => {
    const requested =
      ACCESS3_READ | ACCESS3_LOOKUP | ACCESS3_MODIFY | ACCESS3_EXTEND | ACCESS3_EXECUTE;
    const r = await env.client.access(env.rootFh, requested);
    expect(r.status).toBe(NFS3_OK);
    const granted = r.granted ?? 0;
    expect(granted & ACCESS3_EXECUTE).toBe(0);
    expect(granted & ACCESS3_LOOKUP).toBe(ACCESS3_LOOKUP);
  });

  it("RFC 1813 §3.3.4 ACCESS — regular file: LOOKUP and DELETE bits are meaningless, masked off", async () => {
    const fh = (await env.client.lookup(env.rootFh, "a.txt")).fileHandle!;
    const requested =
      ACCESS3_READ | ACCESS3_LOOKUP | ACCESS3_DELETE | ACCESS3_EXECUTE | ACCESS3_MODIFY;
    const r = await env.client.access(fh, requested);
    expect(r.status).toBe(NFS3_OK);
    const granted = r.granted ?? 0;
    expect(granted & ACCESS3_LOOKUP).toBe(0);
    expect(granted & ACCESS3_DELETE).toBe(0);
    expect(granted & ACCESS3_READ).toBe(ACCESS3_READ);
  });

  it("RFC 1813 §3.3.4 ACCESS — read-only provider drops MODIFY/EXTEND/DELETE bits", async () => {
    const ro = await startTestServer({ provider: { capabilities: "read-only" } });
    try {
      const r = await ro.client.access(
        ro.rootFh,
        ACCESS3_READ | ACCESS3_MODIFY | ACCESS3_EXTEND | ACCESS3_DELETE,
      );
      expect(r.status).toBe(NFS3_OK);
      const granted = r.granted ?? 0;
      expect(granted & ACCESS3_READ).toBe(ACCESS3_READ);
      expect(granted & ACCESS3_MODIFY).toBe(0);
      expect(granted & ACCESS3_EXTEND).toBe(0);
      expect(granted & ACCESS3_DELETE).toBe(0);
    } finally {
      await ro.cleanup();
    }
  });

  // §3.3.5 READLINK ----------------------------------------------------------

  it("RFC 1813 §3.3.5 READLINK — non-symlink target returns NFS3ERR_INVAL", async () => {
    const fh = (await env.client.lookup(env.rootFh, "a.txt")).fileHandle!;
    const r = await env.client.readlink(fh);
    expect(r.status).toBe(NFS3ERR_INVAL);
  });
});
