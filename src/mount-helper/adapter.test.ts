/**
 * adapter.ts — exercise the high-level mountAdapter() flow with fake mount/
 * unmount functions and a real NfsServer (so the start/stop and pidfile
 * lifecycle is wired correctly).
 */

import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { MemoryProvider } from "../provider/memory-provider.ts";
import { mountAdapter } from "./adapter.ts";
import { type Runner } from "./exec.ts";
import { type MountFn, type MountOptions } from "./mount.ts";
import { pidFileLocation, readPidFile, writePidFile } from "./lifecycle.ts";
import type { UnmountFn, UnmountOptions } from "./unmount.ts";

let tmp: string;
let mountPoint: string;

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "nfs-adapter-"));
  mountPoint = path.join(tmp, "mnt");
});
afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

const noopRunner: Runner = {
  async run() {
    return { stdout: "", stderr: "", code: 0, signal: null };
  },
};

interface CapturedMount extends MountOptions {}
interface CapturedUnmount extends UnmountOptions {}

function fakeMount(): { fn: MountFn; calls: CapturedMount[] } {
  const calls: CapturedMount[] = [];
  return {
    calls,
    fn: async (opts) => {
      calls.push(opts);
    },
  };
}
function fakeUnmount(): { fn: UnmountFn; calls: CapturedUnmount[] } {
  const calls: CapturedUnmount[] = [];
  return {
    calls,
    fn: async (opts) => {
      calls.push(opts);
    },
  };
}

describe("mountAdapter", () => {
  it("starts the server, calls the mount fn, persists a PID file, and releases cleanly", async () => {
    const provider = new MemoryProvider();
    const m = fakeMount();
    const u = fakeUnmount();

    const handle = await mountAdapter({
      provider,
      mountPoint,
      stateBaseDirectory: tmp,
      mountId: "unit",
      mountOptions: { runner: noopRunner, platform: "darwin" },
      unmountOptions: { runner: noopRunner, platform: "darwin" },
      mountFn: m.fn,
      unmountFn: u.fn,
    });

    // Server is bound on an ephemeral port.
    expect(handle.address.port).toBeGreaterThan(0);
    expect(handle.mountPoint).toBe(mountPoint);

    // Mount fn invoked with the resolved port.
    expect(m.calls).toHaveLength(1);
    expect(m.calls[0].port).toBe(handle.address.port);
    expect(m.calls[0].mountPoint).toBe(mountPoint);

    // PID file persisted with the right shape.
    const pidLoc = pidFileLocation({ mountId: "unit", baseDirectory: tmp });
    const pid = await readPidFile(pidLoc);
    expect(pid).not.toBeNull();
    expect(pid!.pid).toBe(process.pid);
    expect(pid!.port).toBe(handle.address.port);

    // Mountpoint directory was created.
    const stat = await fs.stat(mountPoint);
    expect(stat.isDirectory()).toBe(true);

    // Release: unmount fn invoked, pid file removed, server torn down.
    await handle.release();
    expect(u.calls).toHaveLength(1);
    expect(u.calls[0].mountPoint).toBe(mountPoint);
    expect(await readPidFile(pidLoc)).toBeNull();
  });

  it("refuses to mount when a live daemon already owns the mountpoint", async () => {
    const provider = new MemoryProvider();
    const pidLoc = pidFileLocation({ mountId: "live", baseDirectory: tmp });
    await writePidFile(pidLoc, {
      pid: process.pid, // alive
      startedAt: new Date().toISOString(),
      serverId: "00",
      mountPoint,
      port: 1,
      host: "127.0.0.1",
      exportName: "/",
    });

    const m = fakeMount();
    const u = fakeUnmount();

    await expect(
      mountAdapter({
        provider,
        mountPoint,
        stateBaseDirectory: tmp,
        mountId: "live",
        mountFn: m.fn,
        unmountFn: u.fn,
        mountOptions: { runner: noopRunner, platform: "darwin" },
      }),
    ).rejects.toThrow(/another daemon is already alive/);
    expect(m.calls).toHaveLength(0);
  });

  it("cleans up after a failed mount fn", async () => {
    const provider = new MemoryProvider();
    const u = fakeUnmount();

    const failingMount: MountFn = async () => {
      throw new Error("mount denied");
    };

    await expect(
      mountAdapter({
        provider,
        mountPoint,
        stateBaseDirectory: tmp,
        mountId: "fail",
        mountFn: failingMount,
        unmountFn: u.fn,
        mountOptions: { runner: noopRunner, platform: "darwin" },
      }),
    ).rejects.toThrow(/mount denied/);

    const pidLoc = pidFileLocation({ mountId: "fail", baseDirectory: tmp });
    expect(await readPidFile(pidLoc)).toBeNull();
  });

  it("release is idempotent", async () => {
    const provider = new MemoryProvider();
    const m = fakeMount();
    const u = fakeUnmount();

    const handle = await mountAdapter({
      provider,
      mountPoint,
      stateBaseDirectory: tmp,
      mountId: "idem",
      mountFn: m.fn,
      unmountFn: u.fn,
      mountOptions: { runner: noopRunner, platform: "darwin" },
      unmountOptions: { runner: noopRunner, platform: "darwin" },
    });

    await handle.release();
    await handle.release();
    expect(u.calls).toHaveLength(1);
  });

  it("preserves recovery state when both unmount attempts fail", async () => {
    const provider = new MemoryProvider();
    const m = fakeMount();
    let unmountCalls = 0;
    const failingUnmount: UnmountFn = async () => {
      unmountCalls++;
      throw new Error(`unmount failed (${unmountCalls})`);
    };
    const logs: string[] = [];
    const handle = await mountAdapter({
      provider,
      mountPoint,
      stateBaseDirectory: tmp,
      mountId: "fail-release",
      mountFn: m.fn,
      unmountFn: failingUnmount,
      mountOptions: { runner: noopRunner, platform: "darwin" },
      unmountOptions: { runner: noopRunner, platform: "darwin" },
      logger: { error: (msg) => logs.push(msg) },
    });

    await expect(handle.release()).rejects.toThrow(/unmount failed \(2\)/);
    // Both the normal and forced attempts ran.
    expect(unmountCalls).toBe(2);

    // Recovery metadata must remain: reclaimStaleMount on the next run
    // depends on the pid file being present.
    const pidLoc = pidFileLocation({ mountId: "fail-release", baseDirectory: tmp });
    expect(await readPidFile(pidLoc)).not.toBeNull();

    // Owned server must stay up so in-flight kernel RPCs still get answers.
    expect(() => handle.server.address()).not.toThrow();

    // Manual teardown for the test.
    await handle.server.stop();
  });

  it("release can be retried after a failed unmount", async () => {
    const provider = new MemoryProvider();
    const m = fakeMount();
    let attempts = 0;
    const flaky: UnmountFn = async () => {
      attempts++;
      // Fail the normal + forced attempt on the first release(); let the
      // retry's normal attempt succeed.
      if (attempts <= 2) throw new Error("still wedged");
    };
    const handle = await mountAdapter({
      provider,
      mountPoint,
      stateBaseDirectory: tmp,
      mountId: "retry-release",
      mountFn: m.fn,
      unmountFn: flaky,
      mountOptions: { runner: noopRunner, platform: "darwin" },
      unmountOptions: { runner: noopRunner, platform: "darwin" },
    });

    await expect(handle.release()).rejects.toThrow(/still wedged/);
    // First release left state intact.
    const pidLoc = pidFileLocation({ mountId: "retry-release", baseDirectory: tmp });
    expect(await readPidFile(pidLoc)).not.toBeNull();

    // Retry succeeds; state is cleaned up now.
    await handle.release();
    expect(await readPidFile(pidLoc)).toBeNull();
  });

  it("reclaims a stale prior mount before mounting again", async () => {
    const provider = new MemoryProvider();
    const pidLoc = pidFileLocation({ mountId: "reclaim", baseDirectory: tmp });
    // Stale PID — guaranteed dead.
    await writePidFile(pidLoc, {
      pid: 2 ** 22 + 1,
      startedAt: new Date().toISOString(),
      serverId: "00",
      mountPoint,
      port: 1,
      host: "127.0.0.1",
      exportName: "/",
    });

    const m = fakeMount();
    const u = fakeUnmount();

    const handle = await mountAdapter({
      provider,
      mountPoint,
      stateBaseDirectory: tmp,
      mountId: "reclaim",
      mountFn: m.fn,
      unmountFn: u.fn,
      mountOptions: { runner: noopRunner, platform: "darwin" },
      unmountOptions: { runner: noopRunner, platform: "darwin" },
    });
    expect(m.calls).toHaveLength(1);
    // Stale PID file replaced with our own.
    const pid = await readPidFile(pidLoc);
    expect(pid?.pid).toBe(process.pid);
    await handle.release();
  });
});
