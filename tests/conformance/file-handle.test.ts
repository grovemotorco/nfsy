/**
 * Conformance — file handles (RFC 1813 §2.3 fhandle3).
 *
 * fhandle3 is opaque to the client but the wire shape has hard caps:
 *   - Length ≤ 64 bytes
 *   - Non-zero length on success
 *   - Server distinguishes BADHANDLE (malformed) from STALE (prior generation)
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  NFS3_OK,
  NFS3ERR_BADHANDLE,
  NFS3ERR_STALE,
  NFSPROC3_GETATTR,
  NFS_PROGRAM,
  NFS_VERSION,
} from "../../src/nfs/types.ts";
import { ACCEPT_GARBAGE_ARGS } from "../../src/rpc/types.ts";
import { type TestEnv, startTestServer } from "../helpers/server.ts";

describe("Conformance — fhandle3 invariants", () => {
  let env: TestEnv;

  beforeEach(async () => {
    env = await startTestServer({ provider: { initial: { "a.txt": "hi" } } });
  });

  afterEach(async () => {
    await env.cleanup();
  });

  it("RFC 1813 §2.3 — every server-issued fhandle3 is non-zero and ≤64 bytes", async () => {
    expect(env.rootFh.length).toBeGreaterThan(0);
    expect(env.rootFh.length).toBeLessThanOrEqual(64);
    const lookup = await env.client.lookup(env.rootFh, "a.txt");
    expect(lookup.fileHandle!.length).toBeGreaterThan(0);
    expect(lookup.fileHandle!.length).toBeLessThanOrEqual(64);
  });

  it("RFC 1813 §3.3.1 — handle with wrong magic byte returns BADHANDLE (not STALE)", async () => {
    const bogus = new Uint8Array(env.rootFh);
    bogus[0] = bogus[0] ^ 0xff; // corrupt magic
    const r = await env.client.getattr(bogus);
    expect(r.status).toBe(NFS3ERR_BADHANDLE);
  });

  it("RFC 1813 §3.3.1 — handle with corrupted CRC returns BADHANDLE (not STALE)", async () => {
    const bogus = new Uint8Array(env.rootFh);
    bogus[bogus.length - 1] = bogus[bogus.length - 1] ^ 0xff;
    const r = await env.client.getattr(bogus);
    expect(r.status).toBe(NFS3ERR_BADHANDLE);
  });

  it("RFC 1813 §3.3.1 — handle from a prior server generation returns STALE", async () => {
    env.provider.rotateGeneration();
    const r = await env.client.getattr(env.rootFh);
    expect(r.status).toBe(NFS3ERR_STALE);
  });

  it("RFC 1813 §2.3 — over-length handle (>64 bytes) trips RPC GARBAGE_ARGS", async () => {
    // The XDR maximum on var_opaque<NFS3_FHSIZE>=64 is enforced by readVarOpaque
    // at the handler layer; an over-cap handle aborts decode and surfaces as
    // GARBAGE_ARGS at the RPC envelope.
    const reply = await env.client.callRaw({
      program: NFS_PROGRAM,
      version: NFS_VERSION,
      procedure: NFSPROC3_GETATTR,
      body: (w) => w.writeVarOpaque(new Uint8Array(65)),
    });
    expect(reply.acceptStatus).toBe(ACCEPT_GARBAGE_ARGS);
  });

  it("RFC 1813 §2.3 — file handle round-trip across procedures: LOOKUP → GETATTR succeeds", async () => {
    const lookup = await env.client.lookup(env.rootFh, "a.txt");
    expect(lookup.status).toBe(NFS3_OK);
    const get = await env.client.getattr(lookup.fileHandle!);
    expect(get.status).toBe(NFS3_OK);
    expect(get.attrs?.size).toBe(2n);
  });
});
