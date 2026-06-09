/**
 * Acceptance — MOUNT v3 surface (RFC 1813 Appendix I).
 *
 * From a client's perspective: "I can hand this server a path, get back a
 * file handle for it, see the auth flavors it expects, and the unmount
 * procedures don't blow up."
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { MNT3_OK, MNT3ERR_NOENT } from "../../src/mount/types.ts";
import { AUTH_SYS } from "../../src/rpc/types.ts";
import { type TestEnv, startTestServer } from "../helpers/server.ts";

describe("Acceptance — MOUNT v3", () => {
  let env: TestEnv;

  beforeEach(async () => {
    env = await startTestServer();
  });

  afterEach(async () => {
    await env.cleanup();
  });

  it("MOUNTPROC3_NULL is a liveness ping that always succeeds", async () => {
    const r = await env.client.mountNull();
    expect(r.acceptStatus).toBe(0);
  });

  it("MOUNTPROC3_MNT '/' returns a usable root file handle", async () => {
    expect(env.rootFh.length).toBeGreaterThan(0);
    expect(env.rootFh.length).toBeLessThanOrEqual(64);
    // Handle is immediately usable for GETATTR — round-trip across the wire.
    const r = await env.client.getattr(env.rootFh);
    expect(r.status).toBe(0);
    expect(r.attrs?.type).toBe(2); // NF3DIR
  });

  it("MOUNTPROC3_MNT advertises only AUTH_SYS", async () => {
    // Re-issue MNT to get the flavor list out of the bootstrap path.
    const r = await env.client.mount("/");
    expect(r.status).toBe(MNT3_OK);
    expect(r.authFlavors).toEqual([AUTH_SYS]);
  });

  it("MOUNTPROC3_MNT of an unknown export returns MNT3ERR_NOENT", async () => {
    const r = await env.client.mount("/nope-not-a-real-export");
    expect(r.status).toBe(MNT3ERR_NOENT);
    expect(r.fileHandle).toBeUndefined();
  });

  it("MOUNTPROC3_MNT accepts the bare export name '/' and the empty string", async () => {
    const slash = await env.client.mount("/");
    expect(slash.status).toBe(MNT3_OK);
    const empty = await env.client.mount("");
    expect(empty.status).toBe(MNT3_OK);
  });

  it("MOUNTPROC3_DUMP returns an empty mount registry", async () => {
    const r = await env.client.dump();
    expect(r.mounts).toEqual([]);
  });

  it("MOUNTPROC3_EXPORT lists the single configured export", async () => {
    const r = await env.client.exportList();
    expect(r.exports).toEqual([{ dir: "/", groups: [] }]);
  });

  it("MOUNTPROC3_UMNT and MOUNTPROC3_UMNTALL are no-ops that succeed", async () => {
    expect((await env.client.umount("/")).status).toBe("ok");
    expect((await env.client.umountAll()).status).toBe("ok");
    // Mount registry stays empty — server is stateless w.r.t. mount tracking.
    expect((await env.client.dump()).mounts).toEqual([]);
  });

  it("exportList survives a custom export name", async () => {
    const env2 = await startTestServer({
      server: { exportName: "/custom-export" },
      // The bootstrap MNT for '/' would fail under a non-default export name.
      skipMount: true,
    });
    try {
      const exp = await env2.client.exportList();
      expect(exp.exports).toEqual([{ dir: "/custom-export", groups: [] }]);
      // The handler accepts '/' as a synonym for any export root, so
      // unconventional paths (anything that's neither '/', '', the export
      // name, nor "$exportName/") get rejected with NOENT.
      const wrong = await env2.client.mount("/not-an-export");
      expect(wrong.status).toBe(MNT3ERR_NOENT);
      const right = await env2.client.mount("/custom-export");
      expect(right.status).toBe(MNT3_OK);
    } finally {
      await env2.cleanup();
    }
  });
});
