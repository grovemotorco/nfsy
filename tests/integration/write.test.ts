/**
 * F2 — basic loopback write tests.
 *
 * Gated by `NFS_INTEGRATION=1`. Exercises the POSIX save patterns every
 * editor decomposes into: CREATE, WRITE, COMMIT, SETATTR (truncate), RENAME,
 * REMOVE.
 *
 * Uses `fs/promises` throughout — synchronous fs calls would deadlock the
 * vitest worker's event loop against its own in-process NFS server.
 */

import { randomBytes } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { MemoryProvider } from "../../src/index.ts";
import { type LoopbackMount, integrationEnabled, mountLoopback } from "../helpers/mount.ts";

const describeIt = integrationEnabled() ? describe : describe.skip;

describeIt("F2 write loopback", () => {
  let mount: LoopbackMount;

  beforeEach(async () => {
    const provider = new MemoryProvider({ initial: { "seed.txt": "seed" } });
    mount = await mountLoopback(provider);
  });

  afterEach(async () => {
    await mount.cleanup();
  });

  it(".1 write overwrites an existing file", async () => {
    const path = join(mount.mountPoint, "seed.txt");
    await writeFile(path, "fresh");
    expect(await readFile(path, "utf8")).toBe("fresh");
  });

  it(".2 write a large buffer round-trips intact", async () => {
    const path = join(mount.mountPoint, "big.bin");
    const bytes = randomBytes(1024 * 1024); // 1 MiB — one full NFS wsize write
    await writeFile(path, bytes);
    const read = await readFile(path);
    expect(read.byteLength).toBe(bytes.byteLength);
    expect(read.equals(bytes)).toBe(true);
  });

  it(".3 copy via read + write preserves content", async () => {
    const src = join(mount.mountPoint, "seed.txt");
    const dst = join(mount.mountPoint, "copy.txt");
    await writeFile(dst, await readFile(src));
    expect(await readFile(dst, "utf8")).toBe("seed");
  });

  it(".4 editor-style temp+rename (VSCode/sed/Obsidian pattern)", async () => {
    const target = join(mount.mountPoint, "target.txt");
    await writeFile(target, "old");
    const tmp = `${target}.tmp-${process.pid}`;
    await writeFile(tmp, "new");
    await rename(tmp, target);
    expect(await readFile(target, "utf8")).toBe("new");
  });

  it(".5 truncate-by-write replaces content", async () => {
    const path = join(mount.mountPoint, "seed.txt");
    await writeFile(path, "x"); // WRITE with O_TRUNC inside writeFile
    expect(await readFile(path, "utf8")).toBe("x");
  });
});
