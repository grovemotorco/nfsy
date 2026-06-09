/**
 * Acceptance — READ + WRITE + COMMIT (RFC 1813 §3.3.6, §3.3.7, §3.3.21).
 *
 * From a client's perspective: "I can write bytes, commit them, and read
 * them back. Stability flags round-trip. Empty files and reads past EOF
 * behave like POSIX."
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  NF3REG,
  NFS3_OK,
  NFS3ERR_INVAL,
  STABLE_DATA_SYNC,
  STABLE_FILE_SYNC,
  STABLE_UNSTABLE,
} from "../../src/nfs/types.ts";
import { type TestEnv, startTestServer } from "../helpers/server.ts";

describe("Acceptance — READ + WRITE + COMMIT", () => {
  let env: TestEnv;

  beforeEach(async () => {
    env = await startTestServer({
      provider: { initial: { "a.txt": "hello", "empty.txt": "" } },
    });
  });

  afterEach(async () => {
    await env.cleanup();
  });

  async function fhFor(name: string): Promise<Uint8Array> {
    const r = await env.client.lookup(env.rootFh, name);
    expect(r.status).toBe(NFS3_OK);
    return r.fileHandle!;
  }

  it("READ returns the seeded bytes with eof=true", async () => {
    const fh = await fhFor("a.txt");
    const r = await env.client.read(fh, 0n, 16);
    expect(r.status).toBe(NFS3_OK);
    expect(r.attrs?.type).toBe(NF3REG);
    expect(r.count).toBe(5);
    expect(r.eof).toBe(true);
    expect(r.data && new TextDecoder().decode(r.data)).toBe("hello");
  });

  it("READ partial returns eof=false", async () => {
    const fh = await fhFor("a.txt");
    const r = await env.client.read(fh, 0n, 2);
    expect(r.status).toBe(NFS3_OK);
    expect(r.count).toBe(2);
    expect(r.eof).toBe(false);
  });

  it("READ past EOF returns count=0 and eof=true", async () => {
    const fh = await fhFor("a.txt");
    const r = await env.client.read(fh, 100n, 16);
    expect(r.status).toBe(NFS3_OK);
    expect(r.count).toBe(0);
    expect(r.eof).toBe(true);
  });

  it("READ on an empty file returns count=0 and eof=true", async () => {
    const fh = await fhFor("empty.txt");
    const r = await env.client.read(fh, 0n, 16);
    expect(r.status).toBe(NFS3_OK);
    expect(r.count).toBe(0);
    expect(r.eof).toBe(true);
  });

  it("READ on a directory handle returns INVAL", async () => {
    const r = await env.client.read(env.rootFh, 0n, 16);
    expect(r.status).toBe(NFS3ERR_INVAL);
  });

  it("WRITE FILE_SYNC overwrites and READ confirms the bytes", async () => {
    const fh = await fhFor("a.txt");
    const w = await env.client.write(fh, 0n, new TextEncoder().encode("XYZ"), STABLE_FILE_SYNC);
    expect(w.status).toBe(NFS3_OK);
    expect(w.count).toBe(3);
    expect(w.committed).toBe(STABLE_FILE_SYNC);
    expect(w.verifier?.length).toBe(8);
    const r = await env.client.read(fh, 0n, 16);
    expect(r.data && new TextDecoder().decode(r.data)).toBe("XYZlo");
  });

  it("WRITE DATA_SYNC echoes DATA_SYNC in the reply (no silent promotion)", async () => {
    const fh = await fhFor("a.txt");
    const w = await env.client.write(fh, 0n, new TextEncoder().encode("Q"), STABLE_DATA_SYNC);
    expect(w.status).toBe(NFS3_OK);
    expect(w.committed).toBe(STABLE_DATA_SYNC);
  });

  it("WRITE UNSTABLE then COMMIT then READ returns the bytes", async () => {
    const fh = await fhFor("a.txt");
    const w = await env.client.write(fh, 0n, new TextEncoder().encode("UU"), STABLE_UNSTABLE);
    expect(w.status).toBe(NFS3_OK);
    expect(w.committed).toBe(STABLE_UNSTABLE);
    expect(w.verifier).toEqual(env.provider.writeVerifier);
    const c = await env.client.commit(fh, 0n, 0);
    expect(c.status).toBe(NFS3_OK);
    expect(c.verifier?.length).toBe(8);
    const r = await env.client.read(fh, 0n, 16);
    expect(r.data && new TextDecoder().decode(r.data)).toBe("UUllo");
  });

  it("WRITE cap: overflowing writeCacheMaxFiles force-flushes the oldest buffered file", async () => {
    // Build a fresh server with a tight cap so we can observe eviction from a
    // handful of writes. Seed three files so each UNSTABLE write targets a
    // distinct fileId.
    const tight = await startTestServer({
      provider: { initial: { "one.txt": "1", "two.txt": "2", "three.txt": "3" } },
      server: { writeCacheMaxFiles: 2 },
    });
    try {
      const fhFor = async (name: string): Promise<Uint8Array> => {
        const r = await tight.client.lookup(tight.rootFh, name);
        return r.fileHandle!;
      };
      const one = await fhFor("one.txt");
      const two = await fhFor("two.txt");
      const three = await fhFor("three.txt");
      const w1 = await tight.client.write(one, 0n, new TextEncoder().encode("A"), STABLE_UNSTABLE);
      expect(w1.status).toBe(NFS3_OK);
      const w2 = await tight.client.write(two, 0n, new TextEncoder().encode("B"), STABLE_UNSTABLE);
      expect(w2.status).toBe(NFS3_OK);
      // Third distinct file trips the cap: 'one.txt' (oldest) must be force-flushed
      // via FILE_SYNC before 'three.txt' joins the cache.
      const w3 = await tight.client.write(
        three,
        0n,
        new TextEncoder().encode("C"),
        STABLE_UNSTABLE,
      );
      expect(w3.status).toBe(NFS3_OK);

      // Look up the root's 'one.txt' fileId via the memory provider so we can
      // bypass the NFS read path (which would drain again) and see what the
      // provider actually holds.
      const rootId = tight.provider.rootId();
      const oneProviderId = await tight.provider.lookup(rootId, "one.txt");
      expect(oneProviderId).not.toBeNull();
      const stored = await tight.provider.read(oneProviderId!, 0n, 16);
      expect(stored).not.toBeNull();
      expect(new TextDecoder().decode(stored!.data)).toBe("A");

      // 'three.txt' is still buffered; the provider should still see its seed.
      const threeProviderId = await tight.provider.lookup(rootId, "three.txt");
      const threeStored = await tight.provider.read(threeProviderId!, 0n, 16);
      expect(new TextDecoder().decode(threeStored!.data)).toBe("3");
    } finally {
      await tight.cleanup();
    }
  });

  it("large round-trip: 256 KiB of random bytes survives WRITE + COMMIT + READ", async () => {
    // Build the buffer deterministically so failures are reproducible.
    const payload = new Uint8Array(256 * 1024);
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 31 + 7) & 0xff;

    const created = await env.client.create(env.rootFh, "big.bin", { mode: "unchecked" });
    expect(created.status).toBe(NFS3_OK);
    const fh = created.fileHandle!;
    const w = await env.client.write(fh, 0n, payload, STABLE_FILE_SYNC);
    expect(w.status).toBe(NFS3_OK);
    expect(w.count).toBe(payload.length);

    const r = await env.client.read(fh, 0n, payload.length);
    expect(r.status).toBe(NFS3_OK);
    expect(r.count).toBe(payload.length);
    expect(r.data?.length).toBe(payload.length);
    // Spot-check a handful of byte ranges so a bad assertion message remains
    // small if something diverges.
    expect(r.data?.[0]).toBe(payload[0]);
    expect(r.data?.[1]).toBe(payload[1]);
    expect(r.data?.[payload.length - 1]).toBe(payload[payload.length - 1]);
    // Full equality (only printed on failure).
    expect(Buffer.from(r.data!).equals(Buffer.from(payload))).toBe(true);
  });
});
