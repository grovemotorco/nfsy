/**
 * Self-tests for the in-process NFS test client. These are meant to be
 * tight regression coverage for the helper itself: every method must
 * round-trip a happy path against the real server, otherwise downstream
 * acceptance/conformance tests will silently miss bugs in the helper's
 * encoders.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { MNT3_OK } from "../../src/mount/types.ts";
import {
  ACCESS3_LOOKUP,
  ACCESS3_READ,
  NF3DIR,
  NF3LNK,
  NF3REG,
  NFS3_OK,
  NFS3ERR_NOENT,
  NFS3ERR_NOTSUPP,
  STABLE_FILE_SYNC,
  STABLE_UNSTABLE,
} from "../../src/nfs/types.ts";
import { NfsTestClient, ZERO_VERIFIER } from "./client.ts";
import { type TestEnv, startTestServer } from "./server.ts";

describe("NfsTestClient — helper self-tests", () => {
  let env: TestEnv;

  beforeEach(async () => {
    env = await startTestServer({
      provider: {
        initial: {
          "a.txt": "hi",
          "sub/b.txt": "BB",
          "link.lnk": "", // overwritten via SYMLINK below in tests that need it
        },
      },
    });
  });

  afterEach(async () => {
    await env.cleanup();
  });

  it('mount("/") returns the root file handle and AUTH_SYS only', async () => {
    // Re-issue MNT explicitly so we test the round-trip without using the
    // bootstrap result; the bootstrap is what we're validating.
    const sidekick = await NfsTestClient.connect(env.host, env.port);
    try {
      const mnt = await sidekick.mount("/");
      expect(mnt.status).toBe(MNT3_OK);
      expect(mnt.fileHandle).toBeDefined();
      expect(mnt.fileHandle?.length).toBeGreaterThan(0);
      expect(mnt.fileHandle?.length).toBeLessThanOrEqual(64);
      expect(mnt.authFlavors).toEqual([1]); // AUTH_SYS
    } finally {
      sidekick.close();
    }
  });

  it("mountNull and nfsNull both ACCEPTED/SUCCESS", async () => {
    const a = await env.client.mountNull();
    expect(a.acceptStatus).toBe(0);
    const b = await env.client.nfsNull();
    expect(b.acceptStatus).toBe(0);
  });

  it("exportList lists the single export", async () => {
    const r = await env.client.exportList();
    expect(r.exports).toEqual([{ dir: "/", groups: [] }]);
  });

  it("dump returns the empty mount registry", async () => {
    const r = await env.client.dump();
    expect(r.mounts).toEqual([]);
  });

  it("umount and umountAll are accepted (server is a no-op)", async () => {
    const u = await env.client.umount("/");
    expect(u.status).toBe("ok");
    const ua = await env.client.umountAll();
    expect(ua.status).toBe("ok");
  });

  it("getattr on root returns DIR fattr3", async () => {
    const r = await env.client.getattr(env.rootFh);
    expect(r.status).toBe(NFS3_OK);
    expect(r.attrs?.type).toBe(NF3DIR);
  });

  it("lookup returns a usable file handle (chained walk)", async () => {
    const sub = await env.client.lookup(env.rootFh, "sub");
    expect(sub.status).toBe(NFS3_OK);
    expect(sub.fileHandle?.length).toBeGreaterThan(0);
    const inner = await env.client.lookup(sub.fileHandle!, "b.txt");
    expect(inner.status).toBe(NFS3_OK);
    expect(inner.fileAttrs?.type).toBe(NF3REG);
    expect(inner.fileAttrs?.size).toBe(2n);
  });

  it("lookup of a missing entry returns NOENT plus dir attrs", async () => {
    const r = await env.client.lookup(env.rootFh, "no-such-file");
    expect(r.status).toBe(NFS3ERR_NOENT);
    expect(r.dirAttrs?.type).toBe(NF3DIR);
  });

  it("access masks bits according to provider capabilities", async () => {
    const r = await env.client.access(env.rootFh, ACCESS3_READ | ACCESS3_LOOKUP);
    expect(r.status).toBe(NFS3_OK);
    // Both bits remain set: rw provider, directory handle.
    expect((r.granted ?? 0) & ACCESS3_READ).toBe(ACCESS3_READ);
    expect((r.granted ?? 0) & ACCESS3_LOOKUP).toBe(ACCESS3_LOOKUP);
  });

  it("read returns the seeded bytes with eof flag", async () => {
    const lookup = await env.client.lookup(env.rootFh, "a.txt");
    const fh = lookup.fileHandle!;
    const r = await env.client.read(fh, 0n, 16);
    expect(r.status).toBe(NFS3_OK);
    expect(r.eof).toBe(true);
    expect(r.count).toBe(2);
    expect(r.data && new TextDecoder().decode(r.data)).toBe("hi");
  });

  it("write FILE_SYNC then read sees the new bytes", async () => {
    const lookup = await env.client.lookup(env.rootFh, "a.txt");
    const fh = lookup.fileHandle!;
    const w = await env.client.write(fh, 0n, new TextEncoder().encode("XY"), STABLE_FILE_SYNC);
    expect(w.status).toBe(NFS3_OK);
    expect(w.count).toBe(2);
    const r = await env.client.read(fh, 0n, 16);
    expect(r.data && new TextDecoder().decode(r.data)).toBe("XY");
  });

  it("UNSTABLE write + COMMIT round-trips the bytes", async () => {
    const lookup = await env.client.lookup(env.rootFh, "a.txt");
    const fh = lookup.fileHandle!;
    const w = await env.client.write(fh, 0n, new TextEncoder().encode("ZZ"), STABLE_UNSTABLE);
    expect(w.status).toBe(NFS3_OK);
    const c = await env.client.commit(fh, 0n, 0);
    expect(c.status).toBe(NFS3_OK);
    expect(c.verifier?.length).toBe(8);
  });

  it("create UNCHECKED + remove round-trip", async () => {
    const c = await env.client.create(env.rootFh, "fresh.txt", { mode: "unchecked" });
    expect(c.status).toBe(NFS3_OK);
    expect(c.fileHandle?.length).toBeGreaterThan(0);
    expect(c.attrs?.type).toBe(NF3REG);
    const rm = await env.client.remove(env.rootFh, "fresh.txt");
    expect(rm.status).toBe(NFS3_OK);
  });

  it("mkdir + rmdir round-trip with WCC", async () => {
    const m = await env.client.mkdir(env.rootFh, "newdir");
    expect(m.status).toBe(NFS3_OK);
    expect(m.attrs?.type).toBe(NF3DIR);
    expect(m.wcc.post).not.toBeNull();
    const rm = await env.client.rmdir(env.rootFh, "newdir");
    expect(rm.status).toBe(NFS3_OK);
  });

  it("symlink + readlink round-trip", async () => {
    const s = await env.client.symlink(env.rootFh, "lnk", "../target");
    expect(s.status).toBe(NFS3_OK);
    expect(s.attrs?.type).toBe(NF3LNK);
    const r = await env.client.readlink(s.fileHandle!);
    expect(r.status).toBe(NFS3_OK);
    expect(r.target).toBe("../target");
  });

  it("rename moves an entry", async () => {
    const r = await env.client.rename(env.rootFh, "a.txt", env.rootFh, "a-renamed.txt");
    expect(r.status).toBe(NFS3_OK);
    const lookup = await env.client.lookup(env.rootFh, "a-renamed.txt");
    expect(lookup.status).toBe(NFS3_OK);
  });

  it('readdir returns ".", "..", and the seeded entries', async () => {
    const r = await env.client.readdir(env.rootFh, 0n, ZERO_VERIFIER, 8192);
    expect(r.status).toBe(NFS3_OK);
    const names = (r.entries ?? []).map((e) => e.name).sort();
    expect(names).toContain(".");
    expect(names).toContain("..");
    expect(names).toContain("a.txt");
    expect(names).toContain("sub");
    expect(r.eof).toBe(true);
  });

  it("readdirplus carries attrs and fhs per entry", async () => {
    const r = await env.client.readdirplus(env.rootFh, 0n, ZERO_VERIFIER, 4096, 8192);
    expect(r.status).toBe(NFS3_OK);
    expect(r.entries?.length).toBeGreaterThan(0);
    for (const e of r.entries ?? []) {
      expect(e.attrs).not.toBeNull();
      expect(e.fileHandle?.length).toBeGreaterThan(0);
    }
  });

  it("fsstat returns the conservative TB/file totals", async () => {
    const r = await env.client.fsstat(env.rootFh);
    expect(r.status).toBe(NFS3_OK);
    expect(r.tbytes).toBeGreaterThan(0n);
  });

  it("fsinfo advertises 1 MiB transfer caps and 1ms time delta", async () => {
    const r = await env.client.fsinfo(env.rootFh);
    expect(r.status).toBe(NFS3_OK);
    expect(r.rtmax).toBe(1024 * 1024);
    expect(r.wtmax).toBe(1024 * 1024);
    expect(r.timeDelta?.nseconds).toBe(1_000_000);
    expect(typeof r.properties).toBe("number");
  });

  it("pathconf reports name_max=255 / case_preserving", async () => {
    const r = await env.client.pathconf(env.rootFh);
    expect(r.status).toBe(NFS3_OK);
    expect(r.nameMax).toBe(255);
    expect(r.casePreserving).toBe(true);
  });

  it("LINK is permanently NOTSUPP with the documented body shape", async () => {
    const lookup = await env.client.lookup(env.rootFh, "a.txt");
    const fh = lookup.fileHandle!;
    const r = await env.client.link(fh, env.rootFh, "hardlink.txt");
    expect(r.status).toBe(NFS3ERR_NOTSUPP);
    expect(r.fileAttrs).toBeNull();
    expect(r.linkdirWcc).toEqual({ pre: null, post: null });
  });

  it("MKNOD is permanently NOTSUPP with wcc_data present", async () => {
    const r = await env.client.mknod(env.rootFh, "fifo", 7);
    expect(r.status).toBe(NFS3ERR_NOTSUPP);
    expect(r.wcc).toEqual({ pre: null, post: null });
  });

  it("multiple in-flight calls on one connection are matched by xid", async () => {
    // Issue several procedures concurrently — the helper must demux replies
    // back to the right awaiter even if they arrive out of order.
    const [g, l, f] = await Promise.all([
      env.client.getattr(env.rootFh),
      env.client.lookup(env.rootFh, "a.txt"),
      env.client.fsinfo(env.rootFh),
    ]);
    expect(g.status).toBe(NFS3_OK);
    expect(l.status).toBe(NFS3_OK);
    expect(f.status).toBe(NFS3_OK);
  });
});
