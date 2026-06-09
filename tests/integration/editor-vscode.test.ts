/**
 * F5 — VSCode save path over a loopback mount.
 *
 * VSCode's save is ultimately an atomic temp+rename (covered exhaustively by
 * F6 editor-syscalls). Driving the real electron binary requires the
 * `@vscode/test-electron` harness, which is out of scope for this package.
 *
 * This file exists to (a) ensure the scenario is tracked and (b) smoke-test
 * that the `code` CLI is callable when present. If `code` is not on PATH
 * (common in CI) the suite skips with a message pointing readers at F6 for
 * the syscall-level coverage.
 *
 * Async fs throughout: the NFS server runs in this worker's event loop, so
 * synchronous syscalls would starve the server of its own RPCs.
 *
 * Gated by `NFS_INTEGRATION=1` plus CLI availability.
 */

import { execFileSync, execFile as execFileCb } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { MemoryProvider } from "../../src/index.ts";
import { type LoopbackMount, integrationEnabled, mountLoopback } from "../helpers/mount.ts";

const execFile = promisify(execFileCb);

function codeAvailable(): boolean {
  try {
    execFileSync("code", ["--version"], { stdio: "ignore", timeout: 5_000 });
    return true;
  } catch {
    return false;
  }
}

const enabled = integrationEnabled() && codeAvailable();
const describeIt = enabled ? describe : describe.skip;

describeIt("F5 editor-vscode", () => {
  let mount: LoopbackMount;

  beforeEach(async () => {
    const provider = new MemoryProvider({ initial: { "note.md": "# hello from nfs\n" } });
    mount = await mountLoopback(provider);
  });

  afterEach(async () => {
    await mount.cleanup();
  });

  it(".1 `code --version` succeeds alongside a live mount", async () => {
    const result = await execFile("code", ["--version"], { timeout: 5_000 });
    expect(result.stdout.length).toBeGreaterThan(0);
    // Read the file via NFS afterwards so the mount is exercised.
    expect(await readFile(join(mount.mountPoint, "note.md"), "utf8")).toBe("# hello from nfs\n");
  });

  it(".2 mount-file writes remain observable after CLI usage", async () => {
    const path = join(mount.mountPoint, "note.md");
    await writeFile(path, "# post-vscode\n");
    expect(await readFile(path, "utf8")).toBe("# post-vscode\n");
  });
});
