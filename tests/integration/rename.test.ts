/**
 * F3 — rename operations over a real loopback mount.
 *
 * Gated by `NFS_INTEGRATION=1`. Covers same-dir, cross-dir, directory
 * rename, target-replacement, and missing-source ENOENT.
 *
 * Uses `fs/promises` so sync fs calls don't block the event loop that the
 * in-process NFS server depends on for RPC replies.
 */

import { readFile, readdir, rename, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { MemoryProvider } from "../../src/index.ts";
import { type LoopbackMount, integrationEnabled, mountLoopback } from "../helpers/mount.ts";

const describeIt = integrationEnabled() ? describe : describe.skip;

/** macOS creates `._name` AppleDouble sidecars when xattrs cross NFS. */
function withoutAppleDouble(entries: readonly string[]): string[] {
  return entries.filter((name) => !name.startsWith("._"));
}

describeIt("F3 rename loopback", () => {
  let mount: LoopbackMount;

  beforeEach(async () => {
    const provider = new MemoryProvider({
      initial: {
        "a.txt": "alpha",
        "existing.txt": "prior",
        "dir1/inner.txt": "one",
        "dir1/keep.txt": "keep",
        "dir2/other.txt": "two",
      },
    });
    mount = await mountLoopback(provider);
  });

  afterEach(async () => {
    await mount.cleanup();
  });

  it(".1 mv within the same directory", async () => {
    const src = join(mount.mountPoint, "a.txt");
    const dst = join(mount.mountPoint, "b.txt");
    await rename(src, dst);
    expect(await readFile(dst, "utf8")).toBe("alpha");
    await expect(stat(src)).rejects.toThrow(/ENOENT/);
  });

  it(".2 mv across directories", async () => {
    const src = join(mount.mountPoint, "dir1/inner.txt");
    const dst = join(mount.mountPoint, "dir2/inner.txt");
    await rename(src, dst);
    expect(await readFile(dst, "utf8")).toBe("one");
    await expect(stat(src)).rejects.toThrow(/ENOENT/);
    expect(withoutAppleDouble(await readdir(join(mount.mountPoint, "dir1")))).toEqual(["keep.txt"]);
  });

  it(".3 mv renames a directory", async () => {
    const src = join(mount.mountPoint, "dir1");
    const dst = join(mount.mountPoint, "renamed-dir");
    await rename(src, dst);
    expect((await stat(dst)).isDirectory()).toBe(true);
    const entries = (await readdir(dst)).sort();
    expect(entries).toContain("keep.txt");
    await expect(stat(src)).rejects.toThrow(/ENOENT/);
  });

  it(".4 mv onto an existing target replaces it atomically", async () => {
    const src = join(mount.mountPoint, "a.txt");
    const dst = join(mount.mountPoint, "existing.txt");
    await rename(src, dst);
    expect(await readFile(dst, "utf8")).toBe("alpha");
    await expect(stat(src)).rejects.toThrow(/ENOENT/);
  });

  it(".5 mv of a missing source fails with ENOENT", async () => {
    const src = join(mount.mountPoint, "nope.txt");
    const dst = join(mount.mountPoint, "other.txt");
    await expect(rename(src, dst)).rejects.toThrow(/ENOENT/);
  });

  it(".6 mv into a new name inside a nested dir preserves bytes", async () => {
    const staged = join(mount.mountPoint, "staged.txt");
    await writeFile(staged, "brand new");
    const dst = join(mount.mountPoint, "dir2/landed.txt");
    await rename(staged, dst);
    expect(await readFile(dst, "utf8")).toBe("brand new");
  });
});
