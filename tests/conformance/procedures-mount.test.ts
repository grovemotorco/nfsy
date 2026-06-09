/**
 * Conformance — MOUNT v3 procedures (RFC 1813 Appendix I §5.2).
 *
 * Procedure-by-procedure wire-shape conformance for the entire MOUNT v3
 * surface. Some procedures (UMNT/UMNTALL/DUMP) are server-side no-ops;
 * we still pin down the wire-shape so a regression in an encoder shows up
 * here, not in a kernel client weeks later.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { MNT3_OK, MNT3ERR_NOENT } from "../../src/mount/types.ts";
import { AUTH_SYS } from "../../src/rpc/types.ts";
import { type TestEnv, startTestServer } from "../helpers/server.ts";

describe("Conformance — MOUNT v3 procedures", () => {
  let env: TestEnv;

  beforeEach(async () => {
    env = await startTestServer();
  });

  afterEach(async () => {
    await env.cleanup();
  });

  it("RFC 1813 §5.2.0 MOUNTPROC3_NULL — no-op procedure, success only", async () => {
    const r = await env.client.mountNull();
    expect(r.acceptStatus).toBe(0);
  });

  it("RFC 1813 §5.2.1 MOUNTPROC3_MNT — success returns fhandle3 + auth flavor list (AUTH_SYS only)", async () => {
    const r = await env.client.mount("/");
    expect(r.status).toBe(MNT3_OK);
    expect(r.fileHandle).toBeDefined();
    expect(r.fileHandle!.length).toBeGreaterThan(0);
    expect(r.fileHandle!.length).toBeLessThanOrEqual(64); // RFC §2.3
    expect(r.authFlavors).toEqual([AUTH_SYS]);
  });

  it("RFC 1813 §5.2.1 MOUNTPROC3_MNT — unknown export → MNT3ERR_NOENT, no fhandle", async () => {
    const r = await env.client.mount("/no-such-export");
    expect(r.status).toBe(MNT3ERR_NOENT);
    expect(r.fileHandle).toBeUndefined();
    expect(r.authFlavors).toBeUndefined();
  });

  it("RFC 1813 §5.2.2 MOUNTPROC3_DUMP — empty mountlist3 (terminator bool=false)", async () => {
    const r = await env.client.dump();
    expect(r.mounts).toEqual([]);
  });

  it("RFC 1813 §5.2.3 MOUNTPROC3_UMNT — accepted with empty body (server is stateless)", async () => {
    const r = await env.client.umount("/");
    expect(r.status).toBe("ok");
  });

  it("RFC 1813 §5.2.4 MOUNTPROC3_UMNTALL — accepted with empty body (server is stateless)", async () => {
    const r = await env.client.umountAll();
    expect(r.status).toBe("ok");
  });

  it("RFC 1813 §5.2.5 MOUNTPROC3_EXPORT — exportnode3 list with single export, terminated by bool=false", async () => {
    const r = await env.client.exportList();
    expect(r.exports).toHaveLength(1);
    expect(r.exports[0]).toEqual({ dir: "/", groups: [] });
  });
});
