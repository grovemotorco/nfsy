/**
 * mount.ts — platform-aware mount facade.
 *
 * Wraps the per-platform mount helpers, validates inputs, and wires up
 * mountpoint creation. Higher-level lifecycle concerns (PID files,
 * stale-mount reclaim, signal handlers) live in `lifecycle.ts` and the
 * top-level `MountAdapter`.
 */

import * as fs from "node:fs/promises";

import { type DarwinMountMode, mountDarwin } from "./darwin.ts";
import { mountLinux } from "./linux.ts";
import { type MountPlatform, UnsupportedPlatformError, detectPlatform } from "./platform.ts";
import type { Runner } from "./exec.ts";

export interface MountOptions {
  /** Absolute path to the mountpoint. Created with mode 0700 if missing. */
  mountPoint: string;
  /** TCP port the daemon is listening on. */
  port: number;
  /** Export name advertised in MNT replies. Defaults to `/`. */
  exportName?: string;
  /** Daemon bind address. Defaults to `127.0.0.1`. */
  host?: string;
  /**
   * Darwin-only. `hard` (default) retries forever on RPC timeout; `soft` fails
   * fast with EIO and marks the mount dead after ~10s. Tests and dev mounts
   * should pick `soft` so a daemon crash doesn't hang Finder.
   */
  mode?: DarwinMountMode;
  /** Extra mount options merged onto platform defaults. */
  extraOptions?: readonly string[];
  /** Process timeout in ms. */
  timeoutMs?: number;
  /** Whether to mkdir the mountpoint if it doesn't exist. Default true. */
  createMountPoint?: boolean;
  /** Override platform detection (test seam). */
  platform?: MountPlatform;
  /** Override the underlying process runner (test seam). */
  runner?: Runner;
}

export type MountFn = (opts: MountOptions) => Promise<void>;

export const mount: MountFn = async (opts) => {
  const platform = opts.platform ?? detectPlatform();
  if (platform === "unsupported") throw new UnsupportedPlatformError(process.platform);

  if (opts.createMountPoint !== false) {
    await ensureMountPoint(opts.mountPoint);
  }

  switch (platform) {
    case "darwin":
      await mountDarwin({
        mountPoint: opts.mountPoint,
        port: opts.port,
        exportName: opts.exportName,
        host: opts.host,
        mode: opts.mode,
        extraOptions: opts.extraOptions,
        timeoutMs: opts.timeoutMs,
        runner: opts.runner,
      });
      return;
    case "linux":
      await mountLinux({
        mountPoint: opts.mountPoint,
        port: opts.port,
        exportName: opts.exportName,
        host: opts.host,
        extraOptions: opts.extraOptions,
        timeoutMs: opts.timeoutMs,
        runner: opts.runner,
      });
      return;
  }
};

async function ensureMountPoint(mountPoint: string): Promise<void> {
  // Mode 0700 follows the macOS user-owned tmpdir convention; sufficient
  // because everything goes over loopback.
  await fs.mkdir(mountPoint, { recursive: true, mode: 0o700 });
}
