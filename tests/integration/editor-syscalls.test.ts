/**
 * F6 — editor save patterns, simulated as syscall sequences.
 *
 * Every editor boils its save behaviour down to one of these patterns. We
 * replay each one directly against the loopback mount so the protocol can be
 * validated without installing vim / VSCode / Obsidian in CI.
 *
 *   VSCode atomic save:  write(.tmp) -> fsync -> rename(.tmp, target)
 *   Vim rename-backup:   rename(target, target~) -> write(target) -> unlink(target~)
 *   Vim in-place (copy): read(target) -> write(target~, orig) -> truncate+write(target)
 *   sed -i:              write(sedXXXXXX) -> rename(sedXXXXXX, target)
 *   write-file-atomic:   write({target}.{rand}) -> fsync -> rename -> (cleanup on fail)
 *
 * Gated by `NFS_INTEGRATION=1`. Portable across macOS and Linux.
 *
 * Uses `fs/promises` exclusively — synchronous syscalls would deadlock the
 * vitest worker's event loop against the in-process NFS server.
 */

import { randomBytes } from "node:crypto";
import { open, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { MemoryProvider } from "../../src/index.ts";
import { type LoopbackMount, integrationEnabled, mountLoopback } from "../helpers/mount.ts";

const describeIt = integrationEnabled() ? describe : describe.skip;

/** open → write → fsync → close, all async so the NFS server can service RPCs. */
async function writeAndFsync(path: string, data: string | Uint8Array): Promise<void> {
  const handle = await open(path, "w");
  try {
    const buf = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
    await handle.write(buf, 0, buf.byteLength, 0);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

describeIt("F6 editor syscall patterns", () => {
  let mount: LoopbackMount;

  beforeEach(async () => {
    const provider = new MemoryProvider({
      initial: {
        "target.txt": "original",
        "doc.md": "# heading\n\nbody\n",
      },
    });
    mount = await mountLoopback(provider);
  });

  afterEach(async () => {
    await mount.cleanup();
  });

  it(".1 VSCode atomic save: write temp, fsync, rename over target", async () => {
    const target = join(mount.mountPoint, "target.txt");
    const tmp = `${target}.vscode-${process.pid}`;
    await writeAndFsync(tmp, "vscode-saved");
    await rename(tmp, target);
    expect(await readFile(target, "utf8")).toBe("vscode-saved");
    await expect(stat(tmp)).rejects.toThrow(/ENOENT/);
  });

  it(".2 VSCode atomic save creating a new file", async () => {
    const target = join(mount.mountPoint, "fresh.txt");
    const tmp = `${target}.vscode-${process.pid}`;
    await writeAndFsync(tmp, "from scratch");
    await rename(tmp, target);
    expect(await readFile(target, "utf8")).toBe("from scratch");
  });

  it(".3 Vim rename-backup: rename target~, write new, unlink backup", async () => {
    const target = join(mount.mountPoint, "target.txt");
    const backup = `${target}~`;
    await rename(target, backup);
    expect(await readFile(backup, "utf8")).toBe("original");
    await writeFile(target, "vim-rewrote");
    await unlink(backup);
    expect(await readFile(target, "utf8")).toBe("vim-rewrote");
    await expect(stat(backup)).rejects.toThrow(/ENOENT/);
  });

  it(".4 Vim backupcopy=yes: read, backup copy, truncate+rewrite in place", async () => {
    const target = join(mount.mountPoint, "doc.md");
    const backup = `${target}~`;
    const original = await readFile(target);
    await writeFile(backup, original);
    await writeFile(target, "# updated\n\nfresh body\n");
    expect(await readFile(target, "utf8")).toBe("# updated\n\nfresh body\n");
    expect(await readFile(backup, "utf8")).toBe("# heading\n\nbody\n");
  });

  it(".5 sed -i pattern: temp in same dir, rename over target", async () => {
    const target = join(mount.mountPoint, "target.txt");
    const tmp = join(mount.mountPoint, `sed${randomBytes(3).toString("hex")}`);
    await writeFile(tmp, "sed-replaced");
    await rename(tmp, target);
    expect(await readFile(target, "utf8")).toBe("sed-replaced");
  });

  it(".6 write-file-atomic: fsynced temp beside target, rename, cleanup", async () => {
    const target = join(mount.mountPoint, "target.txt");
    const tmp = `${target}.${randomBytes(4).toString("hex")}`;
    await writeAndFsync(tmp, "atomic-v2");
    await rename(tmp, target);
    expect(await readFile(target, "utf8")).toBe("atomic-v2");
    await expect(stat(tmp)).rejects.toThrow(/ENOENT/);
  });

  it(".7 repeated atomic saves converge on the latest content", async () => {
    const target = join(mount.mountPoint, "target.txt");
    for (let i = 0; i < 5; i++) {
      const tmp = `${target}.iter-${i}`;
      await writeAndFsync(tmp, `rev-${i}`);
      await rename(tmp, target);
    }
    expect(await readFile(target, "utf8")).toBe("rev-4");
  });

  it(".8 atomic save survives a large payload round-trip", async () => {
    const target = join(mount.mountPoint, "bin.dat");
    const tmp = `${target}.tmp`;
    const payload = randomBytes(512 * 1024); // half a wsize window
    await writeAndFsync(tmp, payload);
    await rename(tmp, target);
    const read = await readFile(target);
    expect(read.byteLength).toBe(payload.byteLength);
    expect(Buffer.from(read).equals(Buffer.from(payload))).toBe(true);
  });
});
