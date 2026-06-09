/**
 * lifecycle.ts — process state, PID files, signal handlers, stale-mount reclaim.
 *
 * Three failure modes the helper must handle:
 *   1. Daemon crashes, mount remains  -> next mount: read PID file → process
 *      dead → force-unmount before re-mounting.
 *   2. Mountpoint orphaned across reboots -> PID file references dead pid;
 *      same recovery.
 *   3. Manual Ctrl-C -> SIGINT/SIGTERM handlers attempt graceful unmount
 *      before exit; on failure, log the path so the user can clean up.
 */

import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { detectPlatform } from "./platform.ts";
import { type UnmountFn, unmount } from "./unmount.ts";

export interface PidFile {
  pid: number;
  startedAt: string; // ISO-8601
  serverId: string; // hex of provider.serverId
  mountPoint: string;
  port: number;
  host: string;
  exportName: string;
}

export interface PidFileLocation {
  /** Directory holding the per-mount state. */
  directory: string;
  /** Absolute path to the JSON pid file. */
  path: string;
}

/**
 * Deterministic on-disk location for a mount's state.
 *
 * Default base is `~/.local/share/nfs-mounts/<id>`; override with
 * `baseDirectory`. The `mountId` should be a stable identifier (e.g. a
 * hash of the mountpoint) so reclaim across daemon restarts can find
 * the prior state.
 */
export function pidFileLocation(args: {
  mountId: string;
  baseDirectory?: string;
}): PidFileLocation {
  const base = args.baseDirectory ?? path.join(os.homedir(), ".local", "share", "nfs-mounts");
  const directory = path.join(base, args.mountId);
  return { directory, path: path.join(directory, "pid") };
}

/** Persist a PidFile to disk; creates the parent directory if needed. */
export async function writePidFile(location: PidFileLocation, payload: PidFile): Promise<void> {
  await fs.mkdir(location.directory, { recursive: true });
  await fs.writeFile(location.path, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
}

/** Read a PidFile if present. Returns `null` for ENOENT. */
export async function readPidFile(location: PidFileLocation): Promise<PidFile | null> {
  try {
    const text = await fs.readFile(location.path, "utf8");
    const json = JSON.parse(text) as PidFile;
    if (!json || typeof json.pid !== "number") return null;
    return json;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/** Best-effort delete of a PidFile. Silent on ENOENT. */
export async function removePidFile(location: PidFileLocation): Promise<void> {
  try {
    await fs.unlink(location.path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
}

/** Returns true if the given PID is alive. Uses `kill(pid, 0)` semantics. */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // ESRCH => no such process; EPERM => exists but we can't signal it.
    if (code === "EPERM") return true;
    return false;
  }
}

export type ReclaimResult = "clean" | "forced" | "alive" | "no-state";

export class ReclaimError extends Error {
  override readonly name = "ReclaimError";
  readonly mountPoint: string;
  constructor(mountPoint: string, cause: unknown) {
    super(
      `Failed to force-unmount stale NFS mount at ${mountPoint}: ${
        cause instanceof Error ? cause.message : String(cause)
      }`,
    );
    this.mountPoint = mountPoint;
    if (cause instanceof Error) this.cause = cause;
  }
}

export interface ReclaimOptions {
  mountPoint: string;
  pidLocation: PidFileLocation;
  unmount?: UnmountFn;
}

/**
 * Decide what to do about a possibly-stale mount before remounting.
 *
 *   no-state — no PID file; mountpoint assumed clean.
 *   alive    — daemon process is still alive; caller should NOT remount
 *              (return without taking action).
 *   clean    — daemon dead, mount missing or already detached; PID file
 *              cleaned up.
 *   forced   — daemon dead but mount still attached; force-unmounted
 *              successfully.
 *
 * Throws `ReclaimError` when the mount was detected but the force-unmount
 * failed. Callers MUST NOT proceed to mount on top of a path that still
 * carries a stale kernel mount.
 */
export async function reclaimStaleMount(opts: ReclaimOptions): Promise<ReclaimResult> {
  const pid = await readPidFile(opts.pidLocation);
  if (!pid) return "no-state";

  if (isProcessAlive(pid.pid)) return "alive";

  // Process is dead. If the mountpoint still has the prior NFS mount we
  // need to force it loose before a fresh mount can land on the same path.
  const wasMounted = await isLikelyMounted(opts.mountPoint);
  if (wasMounted) {
    const unmountFn = opts.unmount ?? unmount;
    try {
      await unmountFn({ mountPoint: opts.mountPoint, force: true });
    } catch (err) {
      // Re-check: the unmount CLI may have raced with something else and
      // the path is actually free now. Only surface an error if the mount
      // is still attached.
      if (await isLikelyMounted(opts.mountPoint)) {
        throw new ReclaimError(opts.mountPoint, err);
      }
    }
  }
  await removePidFile(opts.pidLocation);
  return wasMounted ? "forced" : "clean";
}

/**
 * Cheap-but-not-perfect mount detection. The proper `getmntinfo` syscall
 * isn't exposed by Node; we approximate by checking the mountpoint's stat
 * device id against its parent. Different device ids => something is
 * mounted on the path.
 */
export async function isLikelyMounted(mountPoint: string): Promise<boolean> {
  try {
    const [self, parent] = await Promise.all([
      fs.stat(mountPoint),
      fs.stat(path.dirname(mountPoint)),
    ]);
    return self.dev !== parent.dev;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    // EACCES on the parent path is real but doesn't tell us about a mount;
    // err on the side of "not mounted" so the caller can attempt a fresh mount.
    return false;
  }
}

export interface SignalHandlerOptions {
  mountPoint: string;
  pidLocation?: PidFileLocation;
  unmount?: UnmountFn;
  /** Logger for shutdown progress; defaults to console. */
  logger?: { info?: (m: string) => void; error?: (m: string) => void };
  /** Signals to handle. Default ['SIGINT','SIGTERM','SIGHUP']. */
  signals?: readonly NodeJS.Signals[];
}

export interface SignalHandle {
  /** Detach handlers without exiting. */
  detach(): void;
}

export interface ShutdownOptions {
  mountPoint: string;
  pidLocation?: PidFileLocation;
  unmount?: UnmountFn;
  logger?: { info?: (m: string) => void; error?: (m: string) => void };
}

/**
 * Attempt a graceful then forced unmount. Remove the pid file only when a
 * mount actually detached. Returns a conventional exit code (0 = clean,
 * 1 = the mount may still be wedged).
 *
 * If the unmount fails, the pid file is deliberately kept so the next
 * daemon start can reclaim via `reclaimStaleMount()`.
 */
export async function performShutdown(opts: ShutdownOptions): Promise<number> {
  const logger = opts.logger ?? console;
  const unmountFn = opts.unmount ?? unmount;

  let unmountOk = false;
  try {
    await unmountFn({ mountPoint: opts.mountPoint });
    unmountOk = true;
  } catch (err) {
    try {
      await unmountFn({ mountPoint: opts.mountPoint, force: true });
      unmountOk = true;
    } catch (innerErr) {
      logger.error?.(
        `[nfs] failed to unmount ${opts.mountPoint}: ${
          innerErr instanceof Error ? innerErr.message : String(innerErr)
        }`,
      );
      logger.error?.(`[nfs] please run \`umount -f ${opts.mountPoint}\` manually`);
      logger.error?.(
        `[nfs] (initial unmount error: ${err instanceof Error ? err.message : String(err)})`,
      );
    }
  }

  if (unmountOk && opts.pidLocation) {
    try {
      await removePidFile(opts.pidLocation);
    } catch {
      // best-effort
    }
  }

  return unmountOk ? 0 : 1;
}

/**
 * Install signal handlers that attempt a graceful unmount and pid-file
 * cleanup before letting the process exit. Returns a handle that can
 * detach the listeners (e.g. for tests).
 *
 * Idempotent on repeated signals — if a shutdown is already in flight,
 * the second signal is a hard exit.
 */
export function installSignalHandlers(opts: SignalHandlerOptions): SignalHandle {
  const signals = opts.signals ?? (["SIGINT", "SIGTERM", "SIGHUP"] as const);
  const logger = opts.logger ?? console;

  let shuttingDown = false;
  const handler = async (signal: NodeJS.Signals): Promise<void> => {
    if (shuttingDown) {
      logger.error?.(`[nfs] received ${signal} during shutdown — forcing exit`);
      process.exit(130);
    }
    shuttingDown = true;
    logger.info?.(`[nfs] received ${signal}; unmounting ${opts.mountPoint}`);

    const code = await performShutdown({
      mountPoint: opts.mountPoint,
      pidLocation: opts.pidLocation,
      unmount: opts.unmount,
      logger,
    });
    process.exit(code);
  };

  const wrapped: Record<string, (sig: NodeJS.Signals) => void> = {};
  for (const sig of signals) {
    const fn = (s: NodeJS.Signals = sig): void => {
      void handler(s);
    };
    wrapped[sig] = fn;
    process.on(sig, fn);
  }

  return {
    detach() {
      for (const sig of signals) {
        process.removeListener(sig, wrapped[sig]);
      }
    },
  };
}

export function isUnsupportedHere(): boolean {
  return detectPlatform() === "unsupported";
}

export interface CrashHandlerOptions {
  mountPoint: string;
  pidLocation?: PidFileLocation;
  unmount?: UnmountFn;
  logger?: { info?: (m: string) => void; error?: (m: string) => void };
}

export interface CrashHandle {
  detach(): void;
}

/**
 * Install `uncaughtException` and `unhandledRejection` handlers that attempt a
 * best-effort force-unmount before re-throwing. Covers abnormal exit paths
 * beyond POSIX signals (async errors, unhandled promise rejections, OOM near
 * limits). SIGKILL / OOM from outside the runtime are still unrecoverable —
 * `reclaimStaleMount` on the next daemon start covers those.
 *
 * Intentionally separate from `installSignalHandlers` so callers can opt in
 * independently. A crash triggers a synchronous-best-effort `umount -f`; if
 * that fails, the mountpoint is logged for manual cleanup.
 */
export function installCrashHandlers(opts: CrashHandlerOptions): CrashHandle {
  const logger = opts.logger ?? console;
  const unmountFn = opts.unmount ?? unmount;

  let shuttingDown = false;
  const run = async (reason: string, error: unknown): Promise<void> => {
    if (shuttingDown) {
      logger.error?.(`[nfs] ${reason} during shutdown — hard exit`);
      process.exit(1);
    }
    shuttingDown = true;
    logger.error?.(
      `[nfs] ${reason}: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
    );
    try {
      await unmountFn({ mountPoint: opts.mountPoint, force: true });
      if (opts.pidLocation) await removePidFile(opts.pidLocation).catch(() => {});
    } catch (unmountErr) {
      logger.error?.(
        `[nfs] crash-cleanup failed to unmount ${opts.mountPoint}: ${
          unmountErr instanceof Error ? unmountErr.message : String(unmountErr)
        }`,
      );
      logger.error?.(`[nfs] please run \`umount -f ${opts.mountPoint}\` manually`);
    }
    process.exit(1);
  };

  const onException = (error: Error): void => {
    void run("uncaughtException", error);
  };
  const onRejection = (reason: unknown): void => {
    void run("unhandledRejection", reason);
  };

  process.on("uncaughtException", onException);
  process.on("unhandledRejection", onRejection);

  return {
    detach() {
      process.removeListener("uncaughtException", onException);
      process.removeListener("unhandledRejection", onRejection);
    },
  };
}
