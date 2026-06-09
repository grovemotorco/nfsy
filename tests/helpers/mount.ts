/**
 * Loopback-mount helpers for integration tests.
 *
 * Each test creates a fresh tmpdir mountpoint, mounts a provider against it
 * via `mountAdapter`, and teardown force-unmounts in an `afterEach`.
 *
 * Gated by two conditions:
 *   - `NFS_INTEGRATION=1` in the environment (opt-in — default CI doesn't run)
 *   - Platform detection returns darwin or linux
 *
 * On Linux, `mount.nfs` requires mount privileges. The helper does not invoke
 * sudo automatically; CI should run these tests from an environment that can
 * mount NFS directly. When mounting fails with EACCES/EPERM we surface the
 * error and the test fails — skipping hides real regressions.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  type FileSystemProvider,
  type MountAdapterHandle,
  detectPlatform,
  mountAdapter,
} from "../../src/index.ts";

export function integrationEnabled(): boolean {
  if (process.env.NFS_INTEGRATION !== "1") return false;
  return detectPlatform() !== "unsupported";
}

export interface LoopbackMount {
  handle: MountAdapterHandle;
  mountPoint: string;
  cleanup: () => Promise<void>;
}

export async function mountLoopback(provider: FileSystemProvider): Promise<LoopbackMount> {
  const mountPoint = mkdtempSync(join(tmpdir(), "nfsy-it-"));
  let handle: MountAdapterHandle;
  try {
    handle = await mountAdapter({
      provider,
      mountPoint,
      serverOptions: { port: 0 },
      // Soft mode on darwin: a daemon crash between tests fails fast with EIO
      // and the mount can be force-unmounted immediately, instead of wedging
      // Finder behind a hard-mount retry loop.
      mountOptions: { mode: "soft" },
      installSignals: false,
    });
  } catch (err) {
    try {
      rmSync(mountPoint, { recursive: true, force: true });
    } catch {
      // best-effort
    }
    throw err;
  }

  const cleanup = async (): Promise<void> => {
    try {
      await handle.release();
    } finally {
      try {
        rmSync(mountPoint, { recursive: true, force: true });
      } catch {
        // best-effort; a stuck mount may leave the dir behind
      }
    }
  };

  return { handle, mountPoint, cleanup };
}
