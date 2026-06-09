/**
 * Mount-helper barrel export.
 *
 * The high-level entry point is `mountAdapter()` — it ties an NfsServer
 * to a kernel NFS mount with PID-file lifecycle. The lower-level
 * `mount()`, `unmount()`, and lifecycle helpers are exposed for callers
 * that want to compose the pieces themselves.
 */

export { mountAdapter } from "./adapter.ts";
export type { MountAdapterHandle, MountAdapterOptions } from "./adapter.ts";

export { mount } from "./mount.ts";
export type { MountFn, MountOptions } from "./mount.ts";

export { unmount } from "./unmount.ts";
export type { UnmountFn, UnmountOptions } from "./unmount.ts";

export { mountDarwin, unmountDarwin } from "./darwin.ts";
export type { DarwinMountMode, DarwinMountOptions, DarwinUnmountOptions } from "./darwin.ts";

export { LinuxMountPermissionError, mountLinux, unmountLinux } from "./linux.ts";
export type { LinuxMountOptions, LinuxUnmountOptions } from "./linux.ts";

export {
  installCrashHandlers,
  installSignalHandlers,
  isLikelyMounted,
  isProcessAlive,
  performShutdown,
  pidFileLocation,
  readPidFile,
  reclaimStaleMount,
  removePidFile,
  writePidFile,
} from "./lifecycle.ts";
export type {
  CrashHandle,
  CrashHandlerOptions,
  PidFile,
  PidFileLocation,
  ReclaimOptions,
  ReclaimResult,
  ShutdownOptions,
  SignalHandle,
  SignalHandlerOptions,
} from "./lifecycle.ts";

export { detectPlatform, UnsupportedPlatformError } from "./platform.ts";
export type { MountPlatform } from "./platform.ts";

export { defaultRunner, ExecError } from "./exec.ts";
export type { ExecOptions, ExecResult, Runner } from "./exec.ts";
