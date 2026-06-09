/**
 * Conformance — data-plane procedures (RFC 1813 §3.3.6, §3.3.7, §3.3.21).
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  NFS3_OK,
  NFS3ERR_INVAL,
  NFS_MAX_RW,
  STABLE_DATA_SYNC,
  STABLE_FILE_SYNC,
  STABLE_UNSTABLE,
} from "../../src/nfs/types.ts";
import { type TestEnv, startTestServer } from "../helpers/server.ts";

describe("Conformance — READ / WRITE / COMMIT", () => {
  let env: TestEnv;

  beforeEach(async () => {
    env = await startTestServer({ provider: { initial: { "a.txt": "hello" } } });
  });

  afterEach(async () => {
    await env.cleanup();
  });

  async function fhFor(name: string): Promise<Uint8Array> {
    const r = await env.client.lookup(env.rootFh, name);
    expect(r.status).toBe(NFS3_OK);
    return r.fileHandle!;
  }

  it("RFC 1813 §3.3.6 READ — reply carries count, eof, and exactly count bytes of data", async () => {
    const fh = await fhFor("a.txt");
    const r = await env.client.read(fh, 0n, 100);
    expect(r.status).toBe(NFS3_OK);
    expect(r.count).toBe(5);
    expect(r.data?.length).toBe(5);
    expect(r.eof).toBe(true);
  });

  it("RFC 1813 §3.3.6 READ — non-regular target returns NFS3ERR_INVAL", async () => {
    // Spec explicitly forbids returning ISDIR (an NFSv2 mistake) — directories
    // and other non-regular types must surface as INVAL.
    const r = await env.client.read(env.rootFh, 0n, 16);
    expect(r.status).toBe(NFS3ERR_INVAL);
  });

  it("RFC 1813 §3.3.7 WRITE — reply echoes the requested stability level (no silent promotion)", async () => {
    const fh = await fhFor("a.txt");
    for (const stable of [STABLE_UNSTABLE, STABLE_DATA_SYNC, STABLE_FILE_SYNC] as const) {
      const r = await env.client.write(fh, 0n, new Uint8Array([0x41]), stable);
      expect(r.status).toBe(NFS3_OK);
      expect(r.committed).toBe(stable);
    }
  });

  it("RFC 1813 §3.3.7 WRITE — reply carries an 8-byte writeverf3", async () => {
    const fh = await fhFor("a.txt");
    const r = await env.client.write(fh, 0n, new Uint8Array([0x42]), STABLE_FILE_SYNC);
    expect(r.status).toBe(NFS3_OK);
    expect(r.verifier?.length).toBe(8);
  });

  it("RFC 1813 §3.3.7 WRITE — UNSTABLE reply uses the provider writeVerifier, not random", async () => {
    const fh = await fhFor("a.txt");
    const r = await env.client.write(fh, 0n, new Uint8Array([0x43]), STABLE_UNSTABLE);
    expect(r.status).toBe(NFS3_OK);
    expect(r.verifier).toEqual(env.provider.writeVerifier);
  });

  it("RFC 1813 §3.3.7 WRITE — request data above wtmax is a short write, not GARBAGE_ARGS", async () => {
    const fh = await fhFor("a.txt");
    const payload = new Uint8Array(NFS_MAX_RW + 1);
    payload.fill(0x5a);
    const r = await env.client.write(fh, 0n, payload, STABLE_FILE_SYNC);
    expect(r.status).toBe(NFS3_OK);
    expect(r.count).toBe(NFS_MAX_RW);

    const read = await env.client.read(fh, 0n, NFS_MAX_RW + 16);
    expect(read.status).toBe(NFS3_OK);
    expect(read.count).toBe(NFS_MAX_RW);
    expect(read.data?.length).toBe(NFS_MAX_RW);
  });

  it("RFC 1813 §3.3.7 WRITE — non-regular target returns NFS3ERR_INVAL", async () => {
    const r = await env.client.write(env.rootFh, 0n, new Uint8Array([0x44]), STABLE_FILE_SYNC);
    expect(r.status).toBe(NFS3ERR_INVAL);
  });

  it("RFC 1813 §3.3.21 COMMIT — reply carries an 8-byte verifier on success", async () => {
    const fh = await fhFor("a.txt");
    const r = await env.client.commit(fh, 0n, 0);
    expect(r.status).toBe(NFS3_OK);
    expect(r.verifier?.length).toBe(8);
  });

  it("RFC 1813 §3.3.21 COMMIT — non-regular target returns NFS3ERR_INVAL", async () => {
    const r = await env.client.commit(env.rootFh, 0n, 0);
    expect(r.status).toBe(NFS3ERR_INVAL);
  });
});
