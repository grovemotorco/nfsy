/**
 * lifecycle.ts — PID file IO, process liveness, reclaimStaleMount.
 *
 * Filesystem tests use os.tmpdir() with a unique subdirectory per test;
 * cleanup happens in afterEach.
 */

import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  isProcessAlive,
  performShutdown,
  pidFileLocation,
  readPidFile,
  reclaimStaleMount,
  removePidFile,
  writePidFile,
} from "./lifecycle.ts";
import type { UnmountFn, UnmountOptions } from "./unmount.ts";

let tmp: string;

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "nfs-test-"));
});

afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

describe("pidFileLocation", () => {
  it("returns paths under the supplied baseDirectory", () => {
    const loc = pidFileLocation({ mountId: "abcd", baseDirectory: tmp });
    expect(loc.directory).toBe(path.join(tmp, "abcd"));
    expect(loc.path).toBe(path.join(tmp, "abcd", "pid"));
  });
});

describe("writePidFile / readPidFile / removePidFile", () => {
  it("round-trips a PidFile", async () => {
    const loc = pidFileLocation({ mountId: "rt", baseDirectory: tmp });
    const payload = {
      pid: 1234,
      startedAt: new Date("2030-01-01").toISOString(),
      serverId: "aabbccdd",
      mountPoint: "/mnt",
      port: 2049,
      host: "127.0.0.1",
      exportName: "/",
    };
    await writePidFile(loc, payload);
    const read = await readPidFile(loc);
    expect(read).toEqual(payload);
  });

  it("readPidFile returns null when the file is missing", async () => {
    const loc = pidFileLocation({ mountId: "missing", baseDirectory: tmp });
    expect(await readPidFile(loc)).toBeNull();
  });

  it("removePidFile is silent when the file is missing", async () => {
    const loc = pidFileLocation({ mountId: "gone", baseDirectory: tmp });
    await expect(removePidFile(loc)).resolves.toBeUndefined();
  });
});

describe("isProcessAlive", () => {
  it("reports the current process as alive", () => {
    expect(isProcessAlive(process.pid)).toBe(true);
  });

  it("reports a clearly-dead pid as dead", () => {
    // PIDs > 2^22 are not assigned on Linux/macOS; safe sentinel.
    expect(isProcessAlive(2 ** 22 + 1)).toBe(false);
  });

  it("rejects non-positive pids", () => {
    expect(isProcessAlive(0)).toBe(false);
    expect(isProcessAlive(-1)).toBe(false);
  });
});

describe("reclaimStaleMount", () => {
  it("returns no-state when there is no PID file", async () => {
    const loc = pidFileLocation({ mountId: "r1", baseDirectory: tmp });
    const result = await reclaimStaleMount({
      mountPoint: tmp,
      pidLocation: loc,
    });
    expect(result).toBe("no-state");
  });

  it("returns alive when the PID is still running", async () => {
    const loc = pidFileLocation({ mountId: "r2", baseDirectory: tmp });
    await writePidFile(loc, {
      pid: process.pid, // current process
      startedAt: new Date().toISOString(),
      serverId: "00",
      mountPoint: tmp,
      port: 1,
      host: "127.0.0.1",
      exportName: "/",
    });
    const result = await reclaimStaleMount({ mountPoint: tmp, pidLocation: loc });
    expect(result).toBe("alive");
  });

  it("returns clean when the PID is dead and nothing is mounted", async () => {
    const loc = pidFileLocation({ mountId: "r3", baseDirectory: tmp });
    await writePidFile(loc, {
      pid: 2 ** 22 + 1,
      startedAt: new Date().toISOString(),
      serverId: "00",
      mountPoint: tmp,
      port: 1,
      host: "127.0.0.1",
      exportName: "/",
    });
    const result = await reclaimStaleMount({ mountPoint: tmp, pidLocation: loc });
    expect(result).toBe("clean");
    // PID file should have been cleaned up.
    expect(await readPidFile(loc)).toBeNull();
  });

  it("returns alive without invoking the unmount fn", async () => {
    const loc = pidFileLocation({ mountId: "r4", baseDirectory: tmp });
    await writePidFile(loc, {
      pid: process.pid,
      startedAt: new Date().toISOString(),
      serverId: "00",
      mountPoint: tmp,
      port: 1,
      host: "127.0.0.1",
      exportName: "/",
    });
    let unmountCalled = false;
    const unmount: UnmountFn = async () => {
      unmountCalled = true;
    };
    await reclaimStaleMount({ mountPoint: tmp, pidLocation: loc, unmount });
    expect(unmountCalled).toBe(false);
  });
});

describe("performShutdown", () => {
  it("removes the pid file and returns 0 after a successful unmount", async () => {
    const loc = pidFileLocation({ mountId: "sh1", baseDirectory: tmp });
    await writePidFile(loc, {
      pid: 123,
      startedAt: new Date().toISOString(),
      serverId: "00",
      mountPoint: "/fake",
      port: 1,
      host: "127.0.0.1",
      exportName: "/",
    });
    const calls: UnmountOptions[] = [];
    const unmount: UnmountFn = async (opts) => {
      calls.push(opts);
    };
    const code = await performShutdown({
      mountPoint: "/fake",
      pidLocation: loc,
      unmount,
      logger: { info: () => {}, error: () => {} },
    });
    expect(code).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0].force).toBeUndefined();
    expect(await readPidFile(loc)).toBeNull();
  });

  it("falls back to force unmount and removes pid file on forced success", async () => {
    const loc = pidFileLocation({ mountId: "sh2", baseDirectory: tmp });
    await writePidFile(loc, {
      pid: 123,
      startedAt: new Date().toISOString(),
      serverId: "00",
      mountPoint: "/fake",
      port: 1,
      host: "127.0.0.1",
      exportName: "/",
    });
    const calls: UnmountOptions[] = [];
    const unmount: UnmountFn = async (opts) => {
      calls.push(opts);
      if (!opts.force) throw new Error("first attempt fails");
    };
    const code = await performShutdown({
      mountPoint: "/fake",
      pidLocation: loc,
      unmount,
      logger: { info: () => {}, error: () => {} },
    });
    expect(code).toBe(0);
    expect(calls).toHaveLength(2);
    expect(calls[0].force).toBeUndefined();
    expect(calls[1].force).toBe(true);
    expect(await readPidFile(loc)).toBeNull();
  });

  it("preserves pid file and returns 1 when both unmount attempts fail", async () => {
    const loc = pidFileLocation({ mountId: "sh3", baseDirectory: tmp });
    await writePidFile(loc, {
      pid: 123,
      startedAt: new Date().toISOString(),
      serverId: "00",
      mountPoint: "/fake",
      port: 1,
      host: "127.0.0.1",
      exportName: "/",
    });
    let calls = 0;
    const unmount: UnmountFn = async () => {
      calls++;
      throw new Error("wedged");
    };
    const errors: string[] = [];
    const code = await performShutdown({
      mountPoint: "/fake",
      pidLocation: loc,
      unmount,
      logger: { info: () => {}, error: (m) => errors.push(m) },
    });
    expect(code).toBe(1);
    expect(calls).toBe(2);
    // Pid file stays on disk so the next daemon start can reclaim.
    expect(await readPidFile(loc)).not.toBeNull();
    // Remediation hint is logged.
    expect(errors.some((m) => m.includes("umount -f /fake"))).toBe(true);
  });

  it("subsequent reclaimStaleMount can still run after a failed shutdown", async () => {
    const loc = pidFileLocation({ mountId: "sh4", baseDirectory: tmp });
    // Dead pid, so reclaimStaleMount will consider the daemon gone.
    await writePidFile(loc, {
      pid: 2 ** 22 + 1,
      startedAt: new Date().toISOString(),
      serverId: "00",
      mountPoint: tmp,
      port: 1,
      host: "127.0.0.1",
      exportName: "/",
    });
    const unmount: UnmountFn = async () => {
      throw new Error("still wedged");
    };
    // First attempt fails and leaves state.
    const code = await performShutdown({
      mountPoint: tmp,
      pidLocation: loc,
      unmount,
      logger: { info: () => {}, error: () => {} },
    });
    expect(code).toBe(1);
    expect(await readPidFile(loc)).not.toBeNull();

    // The next daemon start runs reclaimStaleMount. Because the mountpoint
    // path is tmp itself (not a stale mount), isLikelyMounted returns false,
    // the pid file is removed, and the run returns 'clean'.
    const reclaim = await reclaimStaleMount({ mountPoint: tmp, pidLocation: loc });
    expect(reclaim).toBe("clean");
    expect(await readPidFile(loc)).toBeNull();
  });
});
