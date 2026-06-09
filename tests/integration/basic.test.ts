/**
 * F1 — basic loopback read tests.
 *
 * Gated by `NFS_INTEGRATION=1`; runs on macOS and Linux. Skips silently
 * elsewhere so the default `vp test` run stays hermetic.
 *
 * All file-system calls use `fs/promises`: the NFS server runs inside the
 * vitest worker's event loop, so a synchronous syscall would block the server
 * from responding to its own RPC and cause ETIMEDOUT.
 */

import { readFile, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { MemoryProvider } from "../../src/index.ts";
import { type LoopbackMount, integrationEnabled, mountLoopback } from "../helpers/mount.ts";

const describeIt = integrationEnabled() ? describe : describe.skip;

describeIt("F1 basic loopback", () => {
  let mount: LoopbackMount;

  beforeEach(async () => {
    const provider = new MemoryProvider({
      initial: { "hello.txt": "hi", "dir/a.txt": "A", "dir/b.txt": "BB" },
    });
    mount = await mountLoopback(provider);
  });

  afterEach(async () => {
    await mount.cleanup();
  });

  it(".1 stat of a top-level file reports size 2", async () => {
    const st = await stat(join(mount.mountPoint, "hello.txt"));
    expect(st.size).toBe(2);
    expect(st.isFile()).toBe(true);
  });

  it(".2 readFile returns the provider bytes", async () => {
    const content = await readFile(join(mount.mountPoint, "hello.txt"), "utf8");
    expect(content).toBe("hi");
  });

  it(".3 readdir on the mount root lists top-level entries", async () => {
    const entries = (await readdir(mount.mountPoint)).sort();
    expect(entries).toContain("hello.txt");
    expect(entries).toContain("dir");
  });

  it(".4 readdir on a subdirectory lists its children", async () => {
    const entries = (await readdir(join(mount.mountPoint, "dir")))
      .filter((n) => !n.startsWith("._"))
      .sort();
    expect(entries).toEqual(["a.txt", "b.txt"]);
  });

  it(".5 stat on a subdirectory reports directory type", async () => {
    const st = await stat(join(mount.mountPoint, "dir"));
    expect(st.isDirectory()).toBe(true);
  });
});
