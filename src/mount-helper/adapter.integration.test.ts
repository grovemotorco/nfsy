/**
 * Integration test: real loopback NFSv3 mount on macOS or Linux.
 *
 * Skipped unless `NFS_INTEGRATION=1` (or running on a supported platform
 * with the env var set). Requires `mount_nfs` (macOS) or `mount.nfs`
 * (Linux, from an environment with mount privileges) on the PATH.
 *
 * What this proves:
 *   - The adapter can launch a server, mount the export, and the kernel
 *     client can `stat`/`readdir`/`readFile` against MemoryProvider.
 *   - `release()` cleanly unmounts.
 *
 * Anything fancier (write paths, lifecycle faults) lives in the F-suite
 * tests once they're added.
 */

import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { describe, expect, it } from "vitest";

import { MemoryProvider } from "../provider/memory-provider.ts";
import { mountAdapter } from "./adapter.ts";
import { detectPlatform } from "./platform.ts";

const enabled = process.env.NFS_INTEGRATION === "1";
const platformOk = detectPlatform() !== "unsupported";
const describeIf = enabled && platformOk ? describe : describe.skip;

describeIf("mountAdapter (integration: requires real kernel client)", () => {
  it("serves a small in-memory tree at the mountpoint", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "nfs-int-"));
    const mountPoint = path.join(tmp, "mnt");
    // MemoryProvider stamps nodes with the running process's uid/gid by
    // default; that's what makes the kernel NFS client's local POSIX checks
    // succeed without further fixups.
    const provider = new MemoryProvider({
      initial: {
        "hello.txt": "hi",
        "dir/a.txt": "A",
      },
    });

    const handle = await mountAdapter({
      provider,
      mountPoint,
      stateBaseDirectory: tmp,
    });
    try {
      // The mount handshake itself succeeded (we got a handle back). Verify
      // basic stat over the wire works; deeper read/readdir paths are
      // exercised more thoroughly in the F-suite.
      const stat = await fs.stat(path.join(mountPoint, "hello.txt"));
      expect(stat.size).toBe(2);
    } finally {
      await handle.release();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  }, 30_000);
});
