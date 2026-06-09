/**
 * adapter.ts — top-level mount adapter that ties NfsServer to a kernel
 * NFSv3 client mount.
 *
 * Responsibilities:
 *   1. Start the NfsServer (caller may supply one already started).
 *   2. Reclaim any prior stale mount on the same mountpoint.
 *   3. Mount the daemon at the requested path.
 *   4. Persist a PID file so a future incarnation can detect this one.
 *   5. Optionally install signal handlers so Ctrl-C unmounts cleanly.
 *
 * `release()` reverses all of that. Any provider that satisfies
 * `FileSystemProvider` can be loopback-mounted via `MountAdapter`.
 */

import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";

import type { NfsServer, NfsServerAddress, NfsServerOptions } from "../server.ts";
import { NfsServer as NfsServerCtor } from "../server.ts";
import type { FileSystemProvider } from "../provider/types.ts";
import { type MountFn, type MountOptions, mount as defaultMount } from "./mount.ts";
import {
  type PidFile,
  type PidFileLocation,
  type SignalHandle,
  installSignalHandlers,
  pidFileLocation,
  reclaimStaleMount,
  removePidFile,
  writePidFile,
} from "./lifecycle.ts";
import { detectPlatform } from "./platform.ts";
import { type UnmountFn, type UnmountOptions, unmount as defaultUnmount } from "./unmount.ts";

export interface MountAdapterOptions {
  provider: FileSystemProvider;
  /** Absolute path to mount at. */
  mountPoint: string;
  /** Mount-state directory base. Defaults to `~/.local/share/nfs-mounts`. */
  stateBaseDirectory?: string;
  /** Stable mount identifier. Default: hex hash of `mountPoint`. */
  mountId?: string;
  /** Server-side options forwarded to NfsServer. */
  serverOptions?: NfsServerOptions;
  /** Externally-managed server. If provided we won't start/stop it. */
  server?: NfsServer;
  /** Mount-side overrides (mode, extra options, timeout, runner). */
  mountOptions?: Pick<
    MountOptions,
    "mode" | "extraOptions" | "timeoutMs" | "createMountPoint" | "platform" | "runner" | "host"
  >;
  /** Unmount-side overrides. */
  unmountOptions?: Pick<UnmountOptions, "timeoutMs" | "platform" | "runner">;
  /** Install SIGINT/SIGTERM/SIGHUP handlers. Default false. */
  installSignals?: boolean;
  /** Signals to handle when `installSignals` is true. */
  signals?: readonly NodeJS.Signals[];
  /** Override the mount function (test seam). */
  mountFn?: MountFn;
  /** Override the unmount function (test seam). */
  unmountFn?: UnmountFn;
  /** Optional logger; defaults to console. */
  logger?: { info?: (m: string) => void; error?: (m: string) => void };
}

export interface MountAdapterHandle {
  readonly server: NfsServer;
  readonly address: NfsServerAddress;
  readonly mountPoint: string;
  readonly pidLocation: PidFileLocation;
  /** Unmount and tear down the server (if owned by this adapter). */
  release(): Promise<void>;
}

export async function mountAdapter(opts: MountAdapterOptions): Promise<MountAdapterHandle> {
  if (detectPlatform() === "unsupported" && !opts.mountOptions?.platform) {
    throw new Error(
      `MountAdapter is not supported on ${process.platform}. Use sidecar mode instead.`,
    );
  }

  const mountId =
    opts.mountId ?? createHash("sha256").update(opts.mountPoint).digest("hex").slice(0, 16);
  const pidLocation = pidFileLocation({
    mountId,
    baseDirectory: opts.stateBaseDirectory,
  });

  // Reclaim any prior stale mount sitting on this mountpoint.
  const reclaim = await reclaimStaleMount({
    mountPoint: opts.mountPoint,
    pidLocation,
    unmount: opts.unmountFn,
  });
  if (reclaim === "alive") {
    throw new Error(
      `Refusing to mount: another daemon is already alive for ${opts.mountPoint} (see ${pidLocation.path}).`,
    );
  }

  // Make sure the mountpoint exists before either the mount fn or any
  // sanity check that follows. Mode 0700 follows the macOS user-tmpdir
  // convention; everything is loopback so wider perms aren't useful.
  if (opts.mountOptions?.createMountPoint !== false) {
    await mkdir(opts.mountPoint, { recursive: true, mode: 0o700 });
  }

  let server = opts.server;
  let ownsServer = false;
  if (!server) {
    server = new NfsServerCtor(opts.provider, opts.serverOptions ?? {});
    ownsServer = true;
  }

  let address: NfsServerAddress;
  try {
    // If the caller supplied an already-started server, this throws. Try
    // address() first; on failure, start it.
    address = server.address();
  } catch {
    address = await server.start();
  }

  const mountFn = opts.mountFn ?? defaultMount;
  const unmountFn = opts.unmountFn ?? defaultUnmount;

  let signalHandle: SignalHandle | null = null;
  let released = false;

  try {
    await mountFn({
      mountPoint: opts.mountPoint,
      port: address.port,
      host: opts.mountOptions?.host ?? address.host,
      exportName: opts.serverOptions?.exportName ?? "/",
      mode: opts.mountOptions?.mode,
      extraOptions: opts.mountOptions?.extraOptions,
      timeoutMs: opts.mountOptions?.timeoutMs,
      createMountPoint: opts.mountOptions?.createMountPoint,
      platform: opts.mountOptions?.platform,
      runner: opts.mountOptions?.runner,
    });
  } catch (err) {
    if (ownsServer) {
      try {
        await server.stop();
      } catch {
        // best-effort
      }
    }
    throw err;
  }

  const pidPayload: PidFile = {
    pid: process.pid,
    startedAt: new Date().toISOString(),
    serverId: bytesToHex(opts.provider.serverId),
    mountPoint: opts.mountPoint,
    port: address.port,
    host: address.host,
    exportName: opts.serverOptions?.exportName ?? "/",
  };
  await writePidFile(pidLocation, pidPayload);

  const release = async (): Promise<void> => {
    if (released) return;
    try {
      await unmountFn({
        mountPoint: opts.mountPoint,
        timeoutMs: opts.unmountOptions?.timeoutMs,
        platform: opts.unmountOptions?.platform,
        runner: opts.unmountOptions?.runner,
      });
    } catch (err) {
      try {
        await unmountFn({
          mountPoint: opts.mountPoint,
          force: true,
          timeoutMs: opts.unmountOptions?.timeoutMs,
          platform: opts.unmountOptions?.platform,
          runner: opts.unmountOptions?.runner,
        });
      } catch (innerErr) {
        opts.logger?.error?.(
          `[nfs] release: force-unmount failed for ${opts.mountPoint}: ${
            innerErr instanceof Error ? innerErr.message : String(innerErr)
          }`,
        );
        opts.logger?.error?.(
          `[nfs] release: original error: ${err instanceof Error ? err.message : String(err)}`,
        );
        // Kernel mount may still exist. Leave the pid file, signal handler,
        // and (if we own it) the server alone so reclaimStaleMount() can
        // recover on the next run and any in-flight NFS RPCs keep getting
        // answers. Caller may retry release() once the underlying issue
        // clears.
        throw innerErr;
      }
    }
    released = true;
    signalHandle?.detach();
    signalHandle = null;
    try {
      await removePidFile(pidLocation);
    } catch {
      // best-effort
    }
    if (ownsServer) {
      await server.stop();
    }
  };

  if (opts.installSignals) {
    signalHandle = installSignalHandlers({
      mountPoint: opts.mountPoint,
      pidLocation,
      unmount: unmountFn,
      logger: opts.logger,
      signals: opts.signals,
    });
  }

  return {
    server,
    address,
    mountPoint: opts.mountPoint,
    pidLocation,
    release,
  };
}

function bytesToHex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}
