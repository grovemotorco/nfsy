/**
 * darwin.ts — macOS mount/unmount via `mount_nfs` and `umount` / `diskutil`.
 *
 * Default options derived from the spec:
 *   locallocks       — locks served by the kernel client, not the daemon
 *   vers=3           — NFSv3 only
 *   tcp              — TCP transport (UDP is not supported)
 *   rsize/wsize=1MiB — large read/write blocks keep bulk I/O throughput up
 *   actimeo=1        — 1s attribute cache so external edits become visible quickly
 *   port=N,mountport=N — bypass rpcbind by pinning the daemon port directly
 *
 * Soft mode (`mode: 'soft'`) also applies:
 *   soft            — RPC timeouts return EIO instead of retrying forever
 *   timeo=50        — initial retransmit window, tenths of a second (5s)
 *   retrans=2       — retransmits before giving up
 *   deadtimeout=10  — after 10s with no response the mount is marked dead
 *                     and subsequent syscalls fail fast with ENOTCONN
 *
 * macOS does not require sudo for `mount_nfs` to a loopback `127.0.0.1` host
 * targeting a user-owned mountpoint. The daemon must already be listening on
 * `port` before this is called.
 */

import { ExecError, type Runner, defaultRunner } from "./exec.ts";

/**
 * Mount mode.
 *  - `hard` (default): the kernel blocks syscalls until the server responds.
 *    Safe for production writes but means a crashed daemon hangs Finder until
 *    the mount is force-unmounted.
 *  - `soft`: syscalls fail fast with EIO on timeout; after `deadtimeout` with
 *    no response the mount is marked dead and releases cleanly. Recommended
 *    for test/dev loopback mounts where daemon crashes are expected.
 */
export type DarwinMountMode = "hard" | "soft";

export interface DarwinMountOptions {
  /** Mountpoint directory; must already exist. */
  mountPoint: string;
  /** TCP port the daemon is listening on. */
  port: number;
  /** Export name advertised in the daemon's MNT replies. Defaults to `/`. */
  exportName?: string;
  /** Override `127.0.0.1` if the daemon binds to a non-loopback address. */
  host?: string;
  /** Hard (default) or soft mount. See `DarwinMountMode`. */
  mode?: DarwinMountMode;
  /** Custom mount options merged onto the defaults. */
  extraOptions?: readonly string[];
  /** Process timeout in ms. Default 15000. */
  timeoutMs?: number;
  /** Override the underlying process runner (test seam). */
  runner?: Runner;
}

const DEFAULT_TIMEOUT_MS = 15_000;

/**
 * Mount the daemon's export at `mountPoint`. Resolves on success, rejects
 * with ExecError on `mount_nfs` non-zero exit.
 */
export async function mountDarwin(opts: DarwinMountOptions): Promise<void> {
  const runner = opts.runner ?? defaultRunner;
  const port = opts.port;
  if (!Number.isInteger(port) || port <= 0) {
    throw new Error(`port must be a positive integer; got ${port}`);
  }
  const host = opts.host ?? "127.0.0.1";
  const exportName = normalizeExport(opts.exportName);

  const baseOpts = [
    "locallocks",
    "vers=3",
    "tcp",
    "rsize=1048576",
    "wsize=1048576",
    "actimeo=1",
    // The macOS NFS client defaults to reserved-port (<1024) source ports,
    // which require root. Loopback userspace daemons don't care about that
    // so we explicitly opt out and let the kernel use any source port.
    "noresvport",
    `port=${port}`,
    `mountport=${port}`,
  ];
  if (opts.mode === "soft") {
    baseOpts.push("soft", "timeo=50", "retrans=2", "deadtimeout=10");
  }
  const merged = opts.extraOptions ? [...baseOpts, ...opts.extraOptions] : baseOpts;

  await runner.run(
    "/sbin/mount_nfs",
    ["-o", merged.join(","), `${host}:${exportName}`, opts.mountPoint],
    { timeoutMs: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS },
  );
}

export interface DarwinUnmountOptions {
  mountPoint: string;
  /** Use `umount -f` (or `diskutil unmount force`) for stuck mounts. */
  force?: boolean;
  /** Process timeout in ms. Default 15000. */
  timeoutMs?: number;
  /** Override the underlying process runner (test seam). */
  runner?: Runner;
}

/**
 * Unmount on macOS. Non-force path uses `umount`; force path falls back to
 * `diskutil unmount force` if `umount -f` reports the mount busy.
 */
export async function unmountDarwin(opts: DarwinUnmountOptions): Promise<void> {
  const runner = opts.runner ?? defaultRunner;
  const timeout = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  if (!opts.force) {
    await runner.run("/sbin/umount", [opts.mountPoint], { timeoutMs: timeout });
    return;
  }

  try {
    await runner.run("/sbin/umount", ["-f", opts.mountPoint], { timeoutMs: timeout });
    return;
  } catch (err) {
    if (!(err instanceof ExecError)) throw err;
    // Fall through to diskutil.
  }

  await runner.run("/usr/sbin/diskutil", ["unmount", "force", opts.mountPoint], {
    timeoutMs: timeout,
  });
}

function normalizeExport(name?: string): string {
  if (!name || name === "") return "/";
  return name.startsWith("/") ? name : `/${name}`;
}
