/**
 * Conformance — READDIR + READDIRPLUS (RFC 1813 §3.3.16, §3.3.17).
 *
 * The `count` / `dircount` / `maxcount` fields bound the size of the resok
 * body, NOT the entry count. The server must:
 *   - Return TOOSMALL when even one entry doesn't fit
 *   - Set eof=true only when every entry has been delivered
 *   - Return BAD_COOKIE when the cookieverf doesn't match the current
 *     directory state (any structural mutation invalidates it)
 *   - Keep the cookieverf stable across calls when the directory is stable
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { NFS3_OK, NFS3ERR_BAD_COOKIE, NFS3ERR_TOOSMALL } from "../../src/nfs/types.ts";
import { ZERO_VERIFIER } from "../helpers/client.ts";
import { type TestEnv, startTestServer } from "../helpers/server.ts";

describe("Conformance — READDIR / READDIRPLUS", () => {
  let env: TestEnv;

  beforeEach(async () => {
    env = await startTestServer({
      provider: { initial: { "a.txt": "1", "b.txt": "2", "c.txt": "3" } },
    });
  });

  afterEach(async () => {
    await env.cleanup();
  });

  // §3.3.16 READDIR ----------------------------------------------------------

  it("RFC 1813 §3.3.16 READDIR — count too small to fit a single entry → NFS3ERR_TOOSMALL", async () => {
    const r = await env.client.readdir(env.rootFh, 0n, ZERO_VERIFIER, 30);
    expect(r.status).toBe(NFS3ERR_TOOSMALL);
    expect(r.dirAttrs?.type).toBe(2); // NF3DIR — fail body still includes dir attrs
  });

  it("RFC 1813 §3.3.16 READDIR — cookieverf is stable across calls when the dir is stable", async () => {
    const a = await env.client.readdir(env.rootFh, 0n, ZERO_VERIFIER, 8192);
    const b = await env.client.readdir(env.rootFh, 0n, ZERO_VERIFIER, 8192);
    expect(a.status).toBe(NFS3_OK);
    expect(b.status).toBe(NFS3_OK);
    expect(a.cookieVerifier).toEqual(b.cookieVerifier);
  });

  it("RFC 1813 §3.3.16 READDIR — stale cookieverf (after mutation) returns NFS3ERR_BAD_COOKIE", async () => {
    const first = await env.client.readdir(env.rootFh, 0n, ZERO_VERIFIER, 200);
    expect(first.status).toBe(NFS3_OK);
    const verifier = first.cookieVerifier!;
    let lastCookie = 0n;
    for (const e of first.entries ?? []) lastCookie = e.cookie;
    // Mutate.
    await env.client.create(env.rootFh, "d.txt", { mode: "unchecked" });
    const second = await env.client.readdir(env.rootFh, lastCookie, verifier, 8192);
    expect(second.status).toBe(NFS3ERR_BAD_COOKIE);
  });

  it("RFC 1813 §3.3.16 READDIR — cookies returned by the server are usable to resume", async () => {
    // Tight-but-feasible budget. resok overhead alone is 104 bytes (88+8+4+4),
    // so the per-call cap must clear that AND fit at least one entry. 150 is
    // enough for one short entry + overhead, forcing multi-call pagination.
    const seen = new Set<string>();
    let cookie = 0n;
    let verifier = ZERO_VERIFIER;
    let eof = false;
    let iters = 0;
    while (!eof && iters < 20) {
      iters++;
      const r = await env.client.readdir(env.rootFh, cookie, verifier, 150);
      expect(r.status).toBe(NFS3_OK);
      verifier = r.cookieVerifier!;
      for (const e of r.entries ?? []) {
        if (e.cookie > 0n) cookie = e.cookie;
        seen.add(e.name);
      }
      eof = r.eof === true;
    }
    expect(eof).toBe(true);
    expect([...seen].sort()).toEqual([".", "..", "a.txt", "b.txt", "c.txt"]);
  });

  // §3.3.17 READDIRPLUS ------------------------------------------------------

  it("RFC 1813 §3.3.17 READDIRPLUS — every entry carries post_op_attr and post_op_fh3", async () => {
    const r = await env.client.readdirplus(env.rootFh, 0n, ZERO_VERIFIER, 4096, 8192);
    expect(r.status).toBe(NFS3_OK);
    for (const e of r.entries ?? []) {
      expect(e.attrs).not.toBeNull();
      expect(e.fileHandle?.length).toBeGreaterThan(0);
      expect(e.fileHandle!.length).toBeLessThanOrEqual(64);
    }
  });

  it("RFC 1813 §3.3.17 READDIRPLUS — maxcount too small for one plus-entry → NFS3ERR_TOOSMALL", async () => {
    // resok overhead alone is 88 + 8 + 4 + 4 = 104 bytes; 100 can't hold it.
    const r = await env.client.readdirplus(env.rootFh, 0n, ZERO_VERIFIER, 4096, 100);
    expect(r.status).toBe(NFS3ERR_TOOSMALL);
  });
});
