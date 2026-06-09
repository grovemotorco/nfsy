/**
 * Conformance — FSSTAT / FSINFO / PATHCONF (RFC 1813 §3.3.18, §3.3.19, §3.3.20).
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  FSF3_CANSETTIME,
  FSF3_HOMOGENEOUS,
  FSF3_LINK,
  FSF3_SYMLINK,
  NFS3_OK,
} from "../../src/nfs/types.ts";
import { type TestEnv, startTestServer } from "../helpers/server.ts";

describe("Conformance — FSSTAT / FSINFO / PATHCONF", () => {
  let env: TestEnv;

  beforeEach(async () => {
    env = await startTestServer();
  });

  afterEach(async () => {
    await env.cleanup();
  });

  it("RFC 1813 §3.3.18 FSSTAT — every byte/file counter is uint64; invarsec is uint32", async () => {
    const r = await env.client.fsstat(env.rootFh);
    expect(r.status).toBe(NFS3_OK);
    for (const v of [r.tbytes, r.fbytes, r.abytes, r.tfiles, r.ffiles, r.afiles]) {
      expect(typeof v).toBe("bigint");
      expect(v).toBeGreaterThanOrEqual(0n);
    }
    expect(typeof r.invarsec).toBe("number");
  });

  it("RFC 1813 §3.3.19 FSINFO — properties bitmap reflects opt-in feature flags", async () => {
    const r = await env.client.fsinfo(env.rootFh);
    expect(r.status).toBe(NFS3_OK);
    const props = r.properties ?? 0;
    // Default provider opts in to symlinks, canSetTime, homogeneous; LINK is
    // not advertised because the LINK handler is hardcoded NFS3ERR_NOTSUPP.
    expect(props & FSF3_SYMLINK).toBe(FSF3_SYMLINK);
    expect(props & FSF3_CANSETTIME).toBe(FSF3_CANSETTIME);
    expect(props & FSF3_HOMOGENEOUS).toBe(FSF3_HOMOGENEOUS);
    expect(props & FSF3_LINK).toBe(0);
  });

  it("RFC 1813 §3.3.19 FSINFO — provider features.symlinks=false drops FSF3_SYMLINK", async () => {
    const off = await startTestServer({
      provider: {
        features: { symlinks: false, canSetTime: true, homogeneous: true },
        initial: { "a.txt": "x" },
      },
    });
    try {
      const r = await off.client.fsinfo(off.rootFh);
      expect(r.status).toBe(NFS3_OK);
      const props = r.properties ?? 0;
      expect(props & FSF3_SYMLINK).toBe(0);
      expect(props & FSF3_CANSETTIME).toBe(FSF3_CANSETTIME);
    } finally {
      await off.cleanup();
    }
  });

  it("RFC 1813 §3.3.20 PATHCONF — case_preserving=true, no_trunc=true, case_insensitive=false", async () => {
    const r = await env.client.pathconf(env.rootFh);
    expect(r.status).toBe(NFS3_OK);
    expect(r.casePreserving).toBe(true);
    expect(r.noTrunc).toBe(true);
    expect(r.caseInsensitive).toBe(false);
  });
});
