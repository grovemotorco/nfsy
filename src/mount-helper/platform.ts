/**
 * Platform detection for mount/unmount.
 *
 * The mount helper supports macOS and Linux. Windows has no NFSv3 client
 * shipped, and we deliberately don't try to fall back to the SMB shim —
 * sidecar mode (chokidar + LocalFS) is the supported Windows path.
 */

export type MountPlatform = "darwin" | "linux" | "unsupported";

export function detectPlatform(): MountPlatform {
  switch (process.platform) {
    case "darwin":
      return "darwin";
    case "linux":
      return "linux";
    default:
      return "unsupported";
  }
}

export class UnsupportedPlatformError extends Error {
  readonly platform: NodeJS.Platform;
  constructor(platform: NodeJS.Platform) {
    super(
      `NFS mounting is not supported on ${platform}; use sidecar mode (LocalFS + chokidar) instead.`,
    );
    this.name = "UnsupportedPlatformError";
    this.platform = platform;
  }
}
