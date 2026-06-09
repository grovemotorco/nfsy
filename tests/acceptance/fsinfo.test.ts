/**
 * Acceptance — FSSTAT + FSINFO + PATHCONF (RFC 1813 §3.3.18, §3.3.19, §3.3.20).
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  FSF3_CANSETTIME,
  FSF3_HOMOGENEOUS,
  FSF3_LINK,
  FSF3_SYMLINK,
  NFS3_OK,
  NFS_MAX_FILESIZE,
  NFS_MAX_RW,
} from "../../src/nfs/types.ts";
import { type TestEnv, startTestServer } from "../helpers/server.ts";

describe("Acceptance — FSSTAT / FSINFO / PATHCONF", () => {
  let env: TestEnv;

  beforeEach(async () => {
    env = await startTestServer();
  });

  afterEach(async () => {
    await env.cleanup();
  });

  it("FSSTAT reports conservative TB/file totals on a virtual fs", async () => {
    const r = await env.client.fsstat(env.rootFh);
    expect(r.status).toBe(NFS3_OK);
    expect(r.tbytes).toBe(1024n * 1024n * 1024n * 1024n);
    expect(r.fbytes).toBe(r.tbytes);
    expect(r.abytes).toBe(r.tbytes);
    expect(r.invarsec).toBe(0);
  });

  it("FSINFO advertises 1 MiB transfer caps and 8 TiB max file size", async () => {
    const r = await env.client.fsinfo(env.rootFh);
    expect(r.status).toBe(NFS3_OK);
    expect(r.rtmax).toBe(NFS_MAX_RW);
    expect(r.rtpref).toBe(NFS_MAX_RW);
    expect(r.wtmax).toBe(NFS_MAX_RW);
    expect(r.wtpref).toBe(NFS_MAX_RW);
    expect(r.dtpref).toBe(NFS_MAX_RW);
    expect(r.maxFileSize).toBe(NFS_MAX_FILESIZE);
    // Default provider features: symlinks + canSetTime + homogeneous, no LINK.
    const props = r.properties ?? 0;
    expect(props & FSF3_SYMLINK).toBe(FSF3_SYMLINK);
    expect(props & FSF3_CANSETTIME).toBe(FSF3_CANSETTIME);
    expect(props & FSF3_HOMOGENEOUS).toBe(FSF3_HOMOGENEOUS);
    // FSF3_LINK is *not* set: hardlinks are unimplemented at the handler layer.
    expect(props & FSF3_LINK).toBe(0);
  });

  it("PATHCONF reports POSIX-conformant flags", async () => {
    const r = await env.client.pathconf(env.rootFh);
    expect(r.status).toBe(NFS3_OK);
    expect(r.linkmax).toBe(0); // 0 = no advertised limit
    expect(r.nameMax).toBe(255);
    expect(r.noTrunc).toBe(true);
    expect(r.chownRestricted).toBe(false);
    expect(r.caseInsensitive).toBe(false);
    expect(r.casePreserving).toBe(true);
  });
});
