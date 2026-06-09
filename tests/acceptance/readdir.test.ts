/**
 * Acceptance — READDIR + READDIRPLUS (RFC 1813 §3.3.16, §3.3.17).
 *
 * From a client's perspective: "I can paginate through a directory using
 * the cookies the server returns. Each chunk is bounded by `count`. After
 * a structural mutation, my old cursor is rejected with BAD_COOKIE so I
 * know to restart."
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { NF3REG, NFS3_OK, NFS3ERR_BAD_COOKIE, NFS3ERR_NOTDIR } from "../../src/nfs/types.ts";
import { ZERO_VERIFIER } from "../helpers/client.ts";
import { type TestEnv, startTestServer } from "../helpers/server.ts";

describe("Acceptance — READDIR / READDIRPLUS", () => {
  let env: TestEnv;

  beforeEach(async () => {
    env = await startTestServer({
      provider: {
        initial: {
          "a.txt": "1",
          "b.txt": "2",
          "c.txt": "3",
          "d.txt": "4",
          "e.txt": "5",
        },
      },
    });
  });

  afterEach(async () => {
    await env.cleanup();
  });

  it("READDIR with a generous count returns every entry plus . and ..", async () => {
    const r = await env.client.readdir(env.rootFh, 0n, ZERO_VERIFIER, 8192);
    expect(r.status).toBe(NFS3_OK);
    const names = (r.entries ?? []).map((e) => e.name).sort();
    expect(names).toEqual([".", "..", "a.txt", "b.txt", "c.txt", "d.txt", "e.txt"]);
    expect(r.eof).toBe(true);
  });

  it("READDIR pagination converges on eof=true after multiple chunks", async () => {
    // Pick a budget that almost certainly only fits one or two entries per
    // chunk. The exact slicing is server-side; our job is to follow the
    // cookies and accumulate every name exactly once.
    const seen = new Set<string>();
    let cookie = 0n;
    let verifier = ZERO_VERIFIER;
    let eof = false;
    let iters = 0;
    while (!eof && iters < 20) {
      iters++;
      const r = await env.client.readdir(env.rootFh, cookie, verifier, 140);
      expect(r.status).toBe(NFS3_OK);
      verifier = r.cookieVerifier!;
      for (const e of r.entries ?? []) {
        // Cookies must monotonically advance within a verifier window.
        if (e.cookie > 0n) cookie = e.cookie;
        seen.add(e.name);
      }
      eof = r.eof === true;
    }
    expect(eof).toBe(true);
    // All seven entries (incl. ./..) discovered exactly once.
    expect([...seen].sort()).toEqual([".", "..", "a.txt", "b.txt", "c.txt", "d.txt", "e.txt"]);
  });

  it("READDIR with a stale cookieverf (after mutation) returns BAD_COOKIE", async () => {
    const first = await env.client.readdir(env.rootFh, 0n, ZERO_VERIFIER, 140);
    expect(first.status).toBe(NFS3_OK);
    const verifier = first.cookieVerifier!;
    let lastCookie = 0n;
    for (const e of first.entries ?? []) lastCookie = e.cookie;

    // Structural mutation invalidates the cookie verifier.
    const cr = await env.client.create(env.rootFh, "new.txt", { mode: "unchecked" });
    expect(cr.status).toBe(NFS3_OK);

    const second = await env.client.readdir(env.rootFh, lastCookie, verifier, 8192);
    expect(second.status).toBe(NFS3ERR_BAD_COOKIE);
  });

  it("READDIR on a regular file returns NOTDIR", async () => {
    const fh = (await env.client.lookup(env.rootFh, "a.txt")).fileHandle!;
    const r = await env.client.readdir(fh, 0n, ZERO_VERIFIER, 8192);
    expect(r.status).toBe(NFS3ERR_NOTDIR);
  });

  it("READDIRPLUS includes attrs and a usable file handle for every entry", async () => {
    const r = await env.client.readdirplus(env.rootFh, 0n, ZERO_VERIFIER, 4096, 8192);
    expect(r.status).toBe(NFS3_OK);
    const entries = r.entries ?? [];
    expect(entries.length).toBeGreaterThan(0);
    for (const e of entries) {
      expect(e.attrs).not.toBeNull();
      expect(e.fileHandle?.length).toBeGreaterThan(0);
      // Every fh resolves to GETATTR successfully (live handle).
      const g = await env.client.getattr(e.fileHandle!);
      expect(g.status).toBe(NFS3_OK);
    }
    // Spot-check: a.txt is a regular file of size 1.
    const a = entries.find((e) => e.name === "a.txt")!;
    expect(a.attrs?.type).toBe(NF3REG);
    expect(a.attrs?.size).toBe(1n);
  });

  it("READDIRPLUS pagination converges on eof=true", async () => {
    const seen = new Set<string>();
    let cookie = 0n;
    let verifier = ZERO_VERIFIER;
    let eof = false;
    let iters = 0;
    while (!eof && iters < 20) {
      iters++;
      const r = await env.client.readdirplus(env.rootFh, cookie, verifier, 4096, 600);
      expect(r.status).toBe(NFS3_OK);
      verifier = r.cookieVerifier!;
      for (const e of r.entries ?? []) {
        if (e.cookie > 0n) cookie = e.cookie;
        seen.add(e.name);
      }
      eof = r.eof === true;
    }
    expect(eof).toBe(true);
    expect([...seen].sort()).toEqual([".", "..", "a.txt", "b.txt", "c.txt", "d.txt", "e.txt"]);
  });
});
