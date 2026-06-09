/**
 * @grovemotorco/nfs — public surface.
 */

export { NfsServer } from "./server.ts";
export type { NfsServerOptions, NfsServerAddress, ServerLogger } from "./server.ts";

export { MemoryProvider } from "./provider/memory-provider.ts";
export { HandleCache } from "./provider/handle-cache.ts";
export type { HandleCacheOptions, HandleCacheStats } from "./provider/handle-cache.ts";
export type {
  Capabilities,
  ChangeEvent,
  Cookie,
  CookieVerifier,
  CreateMode,
  CreateVerifier,
  DirEntry,
  FileAttributes,
  FileId,
  FileSystemProvider,
  FsFeatures,
  NfsTime,
  NodeType,
  ReadDirResult,
  SetAttr,
  WriteResult,
  WriteStability,
  WriteVerifier,
} from "./provider/types.ts";

export { generateServerId, generateWriteVerifier, makeFileHandleCodec } from "./file-handle.ts";
export type { FileHandleCodec } from "./file-handle.ts";

export { NfsError } from "./errors.ts";

/**
 * 8-byte zero verifier. Providers with no commit logic return this from
 * `commit()` to signal "already stable / no-op" without falsely surfacing
 * NFS3ERR_STALE.
 */
export const ZERO_VERIFIER: Uint8Array = new Uint8Array(8);

export { WriteBuffer } from "./write/buffer.ts";
export type { WriteBufferOptions } from "./write/buffer.ts";

export { WriteCache } from "./write/cache.ts";
export type { PendingWrite, WriteCacheOptions } from "./write/cache.ts";

export { FlushManager } from "./write/flush-manager.ts";
export type {
  Clock as FlushManagerClock,
  FailedIds,
  FlushItem,
  FlushManagerOptions,
  FlushOp,
} from "./write/flush-manager.ts";

export {
  defaultRunner,
  detectPlatform,
  ExecError,
  installCrashHandlers,
  installSignalHandlers,
  isLikelyMounted,
  isProcessAlive,
  LinuxMountPermissionError,
  mount,
  mountAdapter,
  mountDarwin,
  mountLinux,
  performShutdown,
  pidFileLocation,
  readPidFile,
  reclaimStaleMount,
  removePidFile,
  unmount,
  unmountDarwin,
  unmountLinux,
  UnsupportedPlatformError,
  writePidFile,
} from "./mount-helper/index.ts";
export type {
  CrashHandle,
  CrashHandlerOptions,
  DarwinMountOptions,
  DarwinUnmountOptions,
  ExecOptions,
  ExecResult,
  LinuxMountOptions,
  LinuxUnmountOptions,
  MountAdapterHandle,
  MountAdapterOptions,
  MountFn,
  MountOptions,
  MountPlatform,
  PidFile,
  PidFileLocation,
  ReclaimOptions,
  ReclaimResult,
  Runner,
  ShutdownOptions,
  SignalHandle,
  SignalHandlerOptions,
  UnmountFn,
  UnmountOptions,
} from "./mount-helper/index.ts";
