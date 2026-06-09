/**
 * F4 — real vim save over a loopback mount.
 *
 * Exercises vim's write path through NFS with the three `backupcopy` modes
 * that matter in practice (default / no / yes). Auto-skips if `vim` is not on
 * PATH, so the suite stays green on machines without vim installed.
 *
 * Gated by `NFS_INTEGRATION=1`.
 *
 * All child-process and file-system calls use their async variants — the NFS
 * server runs in the same event loop as the test, so a synchronous
 * `execFileSync` would block the server from servicing its own RPCs and cause
 * vim to time out against a soft mount.
 */

import { execFileSync, execFile as execFileCb } from "node:child_process";
import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { MemoryProvider } from "../../src/index.ts";
import { type LoopbackMount, integrationEnabled, mountLoopback } from "../helpers/mount.ts";

const execFile = promisify(execFileCb);

/**
 * Probe for `vim` at module-load time so `describe.skip` can make the
 * right choice before any test declares. This runs before any NFS server
 * exists in-process, so a synchronous exec is safe.
 */
function vimAvailable(): boolean {
  try {
    execFileSync("vim", ["--version"], { stdio: "ignore", timeout: 5_000 });
    return true;
  } catch {
    return false;
  }
}

const enabled = integrationEnabled() && vimAvailable();
const describeIt = enabled ? describe : describe.skip;

/**
 * Run vim in silent ex mode with the given command list. Resolves on success,
 * throws with stderr included on vim non-zero exit.
 */
async function runVim(file: string, commands: readonly string[]): Promise<void> {
  const args = ["-es", "-N", "-u", "NONE"];
  for (const cmd of commands) args.push("-c", cmd);
  args.push(file);
  await execFile("vim", args, {
    timeout: 15_000,
    env: { ...process.env, TERM: "dumb" },
  });
}

describeIt("F4 editor-vim", () => {
  let mount: LoopbackMount;

  beforeEach(async () => {
    const provider = new MemoryProvider({ initial: { "existing.txt": "old line\n" } });
    mount = await mountLoopback(provider);
  });

  afterEach(async () => {
    await mount.cleanup();
  });

  it(".1 creates a new file via default save", async () => {
    const path = join(mount.mountPoint, "fresh.txt");
    await runVim(path, ['call setline(1, "abc")', "write", "quit"]);
    expect(await readFile(path, "utf8")).toBe("abc\n");
  });

  it(".2 default save replaces an existing file", async () => {
    const path = join(mount.mountPoint, "existing.txt");
    await runVim(path, ["%delete _", 'call setline(1, "fresh content")', "write", "quit"]);
    expect(await readFile(path, "utf8")).toBe("fresh content\n");
  });

  it(".3 backupcopy=no save succeeds (rename-then-create)", async () => {
    const path = join(mount.mountPoint, "existing.txt");
    await runVim(path, [
      "set backupcopy=no",
      "%delete _",
      'call setline(1, "rename-backup")',
      "write",
      "quit",
    ]);
    expect(await readFile(path, "utf8")).toBe("rename-backup\n");
  });

  it(".4 backupcopy=yes save succeeds (truncate-in-place)", async () => {
    const path = join(mount.mountPoint, "existing.txt");
    await runVim(path, [
      "set backupcopy=yes",
      "%delete _",
      'call setline(1, "in-place")',
      "write",
      "quit",
    ]);
    expect(await readFile(path, "utf8")).toBe("in-place\n");
  });

  it(".5 explicit backup produces a sibling ~ file", async () => {
    const path = join(mount.mountPoint, "existing.txt");
    await runVim(path, [
      "set backup",
      "set backupext=.bak",
      "%delete _",
      'call setline(1, "with backup")',
      "write",
      "quit",
    ]);
    expect(await readFile(path, "utf8")).toBe("with backup\n");
    const backup = `${path}.bak`;
    expect((await stat(backup)).isFile()).toBe(true);
    expect(await readFile(backup, "utf8")).toBe("old line\n");
  });

  it(".6 appending via vim preserves prior content", async () => {
    const path = join(mount.mountPoint, "seed.txt");
    await writeFile(path, "line1\n");
    await runVim(path, ['call append(line("$"), "line2")', "write", "quit"]);
    expect(await readFile(path, "utf8")).toBe("line1\nline2\n");
  });
});
