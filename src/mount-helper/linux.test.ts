/**
 * linux.ts — unit tests using a fake Runner that captures argv.
 */

import { describe, expect, it } from "vitest";

import { ExecError, type Runner } from "./exec.ts";
import { LinuxMountPermissionError, mountLinux, unmountLinux } from "./linux.ts";

interface CapturedCall {
  command: string;
  args: readonly string[];
}

function makeRunner(impl: (call: CapturedCall) => Promise<void> | void): {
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
        await impl(call);
        return { stdout: "", stderr: "", code: 0, signal: null };
      },
    },
  };
}

const PERMISSION_ERROR = new ExecError({
  command: "mount",
  stdout: "",
  stderr: "mount: only root can do that",
  code: 1,
  signal: null,
});

describe("mountLinux", () => {
  it("builds the canonical mount command line", async () => {
    const cap = makeRunner(() => {});
    await mountLinux({ mountPoint: "/mnt", port: 2049, runner: cap.runner });
    expect(cap.calls).toHaveLength(1);
    const [call] = cap.calls;
    expect(call.command).toBe("mount");
    expect(call.args[0]).toBe("-t");
    expect(call.args[1]).toBe("nfs");
    expect(call.args[2]).toBe("-o");
    const opts = call.args[3].split(",");
    expect(opts).toContain("vers=3");
    expect(opts).toContain("tcp");
    expect(opts).toContain("nolock");
    expect(opts).toContain("port=2049");
    expect(opts).toContain("mountport=2049");
    expect(call.args[4]).toBe("127.0.0.1:/");
    expect(call.args[5]).toBe("/mnt");
  });

  it("does not invoke sudo on mount permission errors", async () => {
    const cap = makeRunner((call) => {
      if (call.command === "mount") throw PERMISSION_ERROR;
    });
    await expect(
      mountLinux({ mountPoint: "/mnt", port: 2049, runner: cap.runner }),
    ).rejects.toThrow(LinuxMountPermissionError);
    expect(cap.calls[0].command).toBe("mount");
    expect(cap.calls).toHaveLength(1);
  });

  it("mount permission errors include remediation text", async () => {
    const cap = makeRunner((call) => {
      if (call.command === "mount") throw PERMISSION_ERROR;
    });
    await expect(
      mountLinux({ mountPoint: "/mnt", port: 2049, runner: cap.runner }),
    ).rejects.toThrow(/will not run sudo automatically/);
  });

  it("does not fall back on non-permission errors", async () => {
    const cap = makeRunner(() => {
      throw new ExecError({
        command: "mount",
        stdout: "",
        stderr: "no route to host",
        code: 32,
        signal: null,
      });
    });
    await expect(
      mountLinux({ mountPoint: "/mnt", port: 2049, runner: cap.runner }),
    ).rejects.toBeInstanceOf(ExecError);
    expect(cap.calls).toHaveLength(1);
  });

  it("rejects non-positive port", async () => {
    const cap = makeRunner(() => {});
    await expect(mountLinux({ mountPoint: "/m", port: -1, runner: cap.runner })).rejects.toThrow(
      /port must be a positive integer/,
    );
  });
});

describe("unmountLinux", () => {
  it("plain umount when force=false", async () => {
    const cap = makeRunner(() => {});
    await unmountLinux({ mountPoint: "/mnt", runner: cap.runner });
    expect(cap.calls).toEqual([{ command: "umount", args: ["/mnt"] }]);
  });

  it("umount -f then -l on force", async () => {
    let attempt = 0;
    const cap = makeRunner((call) => {
      attempt++;
      if (attempt === 1 && call.args[0] === "-f") {
        throw new ExecError({
          command: "umount",
          stdout: "",
          stderr: "busy",
          code: 32,
          signal: null,
        });
      }
    });
    await unmountLinux({ mountPoint: "/mnt", force: true, runner: cap.runner });
    expect(cap.calls).toEqual([
      { command: "umount", args: ["-f", "/mnt"] },
      { command: "umount", args: ["-l", "/mnt"] },
    ]);
  });

  it("does not invoke sudo on unmount permission errors", async () => {
    const cap = makeRunner((call) => {
      if (call.command === "umount") throw PERMISSION_ERROR;
    });
    await expect(unmountLinux({ mountPoint: "/mnt", runner: cap.runner })).rejects.toThrow(
      LinuxMountPermissionError,
    );
    expect(cap.calls).toEqual([{ command: "umount", args: ["/mnt"] }]);
  });
});
