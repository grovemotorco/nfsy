/**
 * Acceptance — LOOKUP + GETATTR (RFC 1813 §3.3.1, §3.3.3).
 *
 * From a client's perspective: "I can walk the namespace, and every handle
 * I get back can be used to read attributes for that object."
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  NF3DIR,
  NF3REG,
  NFS3_OK,
  NFS3ERR_INVAL,
  NFS3ERR_NAMETOOLONG,
  NFS3ERR_NOENT,
  NFS3ERR_STALE,
} from "../../src/nfs/types.ts";
import { type TestEnv, startTestServer } from "../helpers/server.ts";

describe("Acceptance — LOOKUP + GETATTR", () => {
  let env: TestEnv;

  beforeEach(async () => {
    env = await startTestServer({
      provider: { initial: { "a.txt": "hi", "sub/nested/c.txt": "CCC" } },
    });
  });

  afterEach(async () => {
    await env.cleanup();
  });

  it("GETATTR on the root handle reports a directory", async () => {
    const r = await env.client.getattr(env.rootFh);
    expect(r.status).toBe(NFS3_OK);
    expect(r.attrs?.type).toBe(NF3DIR);
    expect(r.attrs?.fileId).toBe(env.provider.rootId());
  });

  it("LOOKUP returns a handle that GETATTR can immediately resolve", async () => {
    const lookup = await env.client.lookup(env.rootFh, "a.txt");
    expect(lookup.status).toBe(NFS3_OK);
    expect(lookup.fileAttrs?.size).toBe(2n);
    const fh = lookup.fileHandle!;
    const attrs = await env.client.getattr(fh);
    expect(attrs.status).toBe(NFS3_OK);
    expect(attrs.attrs?.type).toBe(NF3REG);
    expect(attrs.attrs?.size).toBe(2n);
  });

  it('LOOKUP "." resolves to the same directory', async () => {
    const r = await env.client.lookup(env.rootFh, ".");
    expect(r.status).toBe(NFS3_OK);
    expect(r.fileAttrs?.fileId).toBe(env.provider.rootId());
  });

  it('LOOKUP ".." on root clamps to root', async () => {
    const r = await env.client.lookup(env.rootFh, "..");
    expect(r.status).toBe(NFS3_OK);
    expect(r.fileAttrs?.fileId).toBe(env.provider.rootId());
  });

  it("chained LOOKUP traverses a nested path", async () => {
    const sub = await env.client.lookup(env.rootFh, "sub");
    expect(sub.status).toBe(NFS3_OK);
    const nested = await env.client.lookup(sub.fileHandle!, "nested");
    expect(nested.status).toBe(NFS3_OK);
    const file = await env.client.lookup(nested.fileHandle!, "c.txt");
    expect(file.status).toBe(NFS3_OK);
    expect(file.fileAttrs?.size).toBe(3n);
  });

  it("LOOKUP of a missing entry returns NOENT and includes dir attrs", async () => {
    const r = await env.client.lookup(env.rootFh, "nope.txt");
    expect(r.status).toBe(NFS3ERR_NOENT);
    expect(r.dirAttrs?.type).toBe(NF3DIR);
  });

  it('LOOKUP rejects a name containing "/" with INVAL', async () => {
    const r = await env.client.lookup(env.rootFh, "a/b");
    expect(r.status).toBe(NFS3ERR_INVAL);
  });

  it("LOOKUP rejects a 256-byte name with NAMETOOLONG", async () => {
    const r = await env.client.lookup(env.rootFh, "a".repeat(256));
    expect(r.status).toBe(NFS3ERR_NAMETOOLONG);
  });

  it("GETATTR on a stale handle (rotated server generation) returns STALE", async () => {
    // Mint a handle, rotate the provider's identity, then try to use it.
    // The codec is keyed on serverId at call time, so old handles fail.
    env.provider.rotateGeneration();
    const r = await env.client.getattr(env.rootFh);
    expect(r.status).toBe(NFS3ERR_STALE);
  });
});
