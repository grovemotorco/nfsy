/**
 * darwin.ts — unit tests using a fake Runner that captures argv.
 */

import { describe, expect, it } from "vitest";

import { mountDarwin, unmountDarwin } from "./darwin.ts";
import { ExecError, type Runner } from "./exec.ts";

interface CapturedCall {
  command: string;
  args: readonly string[];
}

function captureRunner(impl?: (call: CapturedCall) => void | Promise<void>): {
  runner: Runner;
  calls: CapturedCall[];
} {
  const calls: CapturedCall[] = [];
  return {
    calls,
    runner: {
      async run(command, args) {
        const call = { command, args };
        calls.push(call);
        await impl?.(call);
        return { stdout: "", stderr: "", code: 0, signal: null };
      },
    },
  };
}

describe("mountDarwin", () => {
  it("builds the canonical mount_nfs command line", async () => {
    const cap = captureRunner();
    await mountDarwin({
      mountPoint: "/Users/me/mnt",
      port: 2049,
      runner: cap.runner,
    });
    expect(cap.calls).toHaveLength(1);
    const [call] = cap.calls;
    expect(call.command).toBe("/sbin/mount_nfs");
    expect(call.args[0]).toBe("-o");
    const opts = call.args[1].split(",");
    expect(opts).toContain("locallocks");
    expect(opts).toContain("vers=3");
    expect(opts).toContain("tcp");
    expect(opts).toContain("rsize=1048576");
    expect(opts).toContain("wsize=1048576");
    expect(opts).toContain("actimeo=1");
    expect(opts).toContain("port=2049");
    expect(opts).toContain("mountport=2049");
    expect(call.args[2]).toBe("127.0.0.1:/");
    expect(call.args[3]).toBe("/Users/me/mnt");
  });

  it("honors host, exportName, and extraOptions", async () => {
    const cap = captureRunner();
    await mountDarwin({
      mountPoint: "/mnt",
      port: 12345,
      host: "10.0.0.5",
      exportName: "workspace",
      extraOptions: ["retrans=3"],
      runner: cap.runner,
    });
    const [call] = cap.calls;
    const opts = call.args[1].split(",");
    expect(opts).toContain("retrans=3");
    expect(call.args[2]).toBe("10.0.0.5:/workspace");
  });

  it("rejects non-positive port", async () => {
    const cap = captureRunner();
    await expect(mountDarwin({ mountPoint: "/m", port: 0, runner: cap.runner })).rejects.toThrow(
      /port must be a positive integer/,
    );
  });

  it("omits soft-mount options in hard mode (default)", async () => {
    const cap = captureRunner();
    await mountDarwin({ mountPoint: "/m", port: 9999, runner: cap.runner });
    const opts = cap.calls[0].args[1].split(",");
    expect(opts).not.toContain("soft");
    expect(opts.some((o) => o.startsWith("timeo="))).toBe(false);
    expect(opts.some((o) => o.startsWith("deadtimeout="))).toBe(false);
  });

  it("adds soft, timeo, retrans and deadtimeout in soft mode", async () => {
    const cap = captureRunner();
    await mountDarwin({ mountPoint: "/m", port: 9999, mode: "soft", runner: cap.runner });
    const opts = cap.calls[0].args[1].split(",");
    expect(opts).toContain("soft");
    expect(opts).toContain("timeo=50");
    expect(opts).toContain("retrans=2");
    expect(opts).toContain("deadtimeout=10");
  });
});

describe("unmountDarwin", () => {
  it("uses plain umount when force=false", async () => {
    const cap = captureRunner();
    await unmountDarwin({ mountPoint: "/mnt", runner: cap.runner });
    expect(cap.calls).toEqual([{ command: "/sbin/umount", args: ["/mnt"] }]);
  });

  it("uses umount -f when force=true", async () => {
    const cap = captureRunner();
    await unmountDarwin({ mountPoint: "/mnt", force: true, runner: cap.runner });
    expect(cap.calls).toEqual([{ command: "/sbin/umount", args: ["-f", "/mnt"] }]);
  });

  it("falls back to diskutil when umount -f fails", async () => {
    const calls: CapturedCall[] = [];
    const runner: Runner = {
      async run(command, args) {
        calls.push({ command, args });
        if (command === "/sbin/umount" && args[0] === "-f") {
          throw new ExecError({
            command: "umount",
            stdout: "",
            stderr: "Resource busy",
            code: 16,
            signal: null,
          });
        }
        return { stdout: "", stderr: "", code: 0, signal: null };
      },
    };
    await unmountDarwin({ mountPoint: "/mnt", force: true, runner });
    expect(calls).toEqual([
      { command: "/sbin/umount", args: ["-f", "/mnt"] },
      { command: "/usr/sbin/diskutil", args: ["unmount", "force", "/mnt"] },
    ]);
  });
});
