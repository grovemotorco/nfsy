/**
 * unmount.ts — platform-aware unmount facade.
 */

import { unmountDarwin } from "./darwin.ts";
import { unmountLinux } from "./linux.ts";
import { type MountPlatform, UnsupportedPlatformError, detectPlatform } from "./platform.ts";
import type { Runner } from "./exec.ts";

export interface UnmountOptions {
  mountPoint: string;
  /** Force-unmount: try `-f`, then platform-specific fallback. */
  force?: boolean;
  timeoutMs?: number;
  /** Override platform detection (test seam). */
  platform?: MountPlatform;
  /** Override the underlying process runner (test seam). */
  runner?: Runner;
}

export type UnmountFn = (opts: UnmountOptions) => Promise<void>;

export const unmount: UnmountFn = async (opts) => {
  const platform = opts.platform ?? detectPlatform();

  switch (platform) {
    case "darwin":
      await unmountDarwin({
        mountPoint: opts.mountPoint,
        force: opts.force,
        timeoutMs: opts.timeoutMs,
        runner: opts.runner,
      });
      return;
    case "linux":
      await unmountLinux({
        mountPoint: opts.mountPoint,
        force: opts.force,
        timeoutMs: opts.timeoutMs,
        runner: opts.runner,
      });
      return;
    case "unsupported":
      throw new UnsupportedPlatformError(process.platform);
  }
};
