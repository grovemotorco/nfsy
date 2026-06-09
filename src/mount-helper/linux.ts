/**
 * linux.ts — Linux mount/unmount via `mount` (with NFS support) and `umount`.
 *
 * Default options derived from the spec:
 *   vers=3           — NFSv3 only
 *   tcp              — TCP transport
 *   rsize/wsize=1MiB — large read/write blocks keep bulk I/O throughput up
 *   actimeo=1        — 1s attribute cache
 *   nolock           — userspace daemon already serves locks; avoid statd
 *   port=N,mountport=N — bypass rpcbind by pinning the daemon port directly
 *
 * Privilege policy:
 *   1. Try `mount -t nfs ...` directly.
 *   2. On EACCES/EPERM/root-required failures, surface a structured error.
 *
 * The helper deliberately does not run sudo automatically. Callers should make
 * privilege elevation explicit so caller-owned state does not silently move
 * under root's HOME.
 */

import { ExecError, type Runner, defaultRunner } from "./exec.ts";

export interface LinuxMountOptions {
  mountPoint: string;
  port: number;
  exportName?: string;
  host?: string;
  extraOptions?: readonly string[];
  timeoutMs?: number;
  runner?: Runner;
}

const DEFAULT_TIMEOUT_MS = 15_000;

type LinuxPrivilegeOperation = "mount" | "unmount";

export class LinuxMountPermissionError extends Error {
  override readonly name = "LinuxMountPermissionError";
  readonly operation: LinuxPrivilegeOperation;
  readonly cause: ExecError;

  constructor(operation: LinuxPrivilegeOperation, cause: ExecError) {
    super(buildPermissionMessage(operation, cause));
    this.operation = operation;
    this.cause = cause;
  }
}

export async function mountLinux(opts: LinuxMountOptions): Promise<void> {
  const runner = opts.runner ?? defaultRunner;
  const port = opts.port;
  if (!Number.isInteger(port) || port <= 0) {
    throw new Error(`port must be a positive integer; got ${port}`);
  }
  const host = opts.host ?? "127.0.0.1";
  const exportName = normalizeExport(opts.exportName);

  const baseOpts = [
    "vers=3",
    "tcp",
    "rsize=1048576",
    "wsize=1048576",
    "actimeo=1",
    "nolock",
    `port=${port}`,
    `mountport=${port}`,
  ];
  const merged = opts.extraOptions ? [...baseOpts, ...opts.extraOptions] : baseOpts;
  const args = ["-t", "nfs", "-o", merged.join(","), `${host}:${exportName}`, opts.mountPoint];

  try {
    await runner.run("mount", args, { timeoutMs: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS });
  } catch (err) {
    if (!(err instanceof ExecError)) throw err;
    if (looksLikePermissionError(err)) throw new LinuxMountPermissionError("mount", err);
    throw err;
  }
}

export interface LinuxUnmountOptions {
  mountPoint: string;
  /** Try `umount -f`, then `umount -l` (lazy) on failure. */
  force?: boolean;
  timeoutMs?: number;
  runner?: Runner;
}

/**
 * Unmount on Linux. With `force`, attempts `umount -f` then `umount -l`
 * (lazy) before giving up. The helper never invokes sudo automatically.
 */
export async function unmountLinux(opts: LinuxUnmountOptions): Promise<void> {
  const runner = opts.runner ?? defaultRunner;
  const timeout = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  const argsList: string[][] = opts.force
    ? [
        ["-f", opts.mountPoint],
        ["-l", opts.mountPoint],
      ]
    : [[opts.mountPoint]];

  let lastErr: unknown = null;
  for (const args of argsList) {
    try {
      await runner.run("umount", args, { timeoutMs: timeout });
      return;
    } catch (err) {
      if (err instanceof ExecError && looksLikePermissionError(err)) {
        throw new LinuxMountPermissionError("unmount", err);
      }
      lastErr = err;
      // Try the next variant (force list); fall through.
    }
  }
  throw lastErr ?? new Error("unmount failed");
}

function looksLikePermissionError(err: ExecError): boolean {
  const text = `${err.stderr}\n${err.stdout}`.toLowerCase();
  return (
    text.includes("permission denied") ||
    text.includes("operation not permitted") ||
    text.includes("only root") ||
    text.includes("must be superuser") ||
    text.includes("super-user") ||
    text.includes("cap_sys_admin") ||
    err.code === 1
  );
}

function buildPermissionMessage(operation: LinuxPrivilegeOperation, err: ExecError): string {
  const command = operation === "mount" ? "mount -t nfs" : "umount";
  const detail = (err.stderr || err.stdout).trim();
  const suffix = detail ? `\n\nUnderlying ${command} error:\n${detail}` : "";
  return `[nfs] Linux NFS ${operation} requires OS mount privileges.

This helper will not run sudo automatically. Re-run from a shell that already holds mount privileges (e.g. CAP_SYS_ADMIN) or install a setuid/helper binary for ${command}. Running the calling process under sudo is not recommended — it relocates caller-owned state under root's HOME.${suffix}`;
}

function normalizeExport(name?: string): string {
  if (!name || name === "") return "/";
  return name.startsWith("/") ? name : `/${name}`;
}
