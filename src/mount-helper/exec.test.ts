/**
 * exec helpers — verify ExecError shape and the default runner happy path.
 */

import { describe, expect, it } from "vitest";

import { defaultRunner, ExecError } from "./exec.ts";

describe("ExecError", () => {
  it("carries stdout/stderr/code/signal", () => {
    const err = new ExecError({
      command: "foo bar",
      stdout: "out",
      stderr: "err",
      code: 1,
      signal: null,
    });
    expect(err.code).toBe(1);
    expect(err.stdout).toBe("out");
    expect(err.stderr).toBe("err");
    expect(err.signal).toBeNull();
    expect(err.message).toContain("foo bar");
    expect(err.message).toContain("exited with code 1");
  });

  it("truncates long stderr in the message but keeps the field intact", () => {
    const long = "x".repeat(1000);
    const err = new ExecError({ command: "cmd", stdout: "", stderr: long, code: 2, signal: null });
    expect(err.stderr).toHaveLength(1000);
    expect(err.message.length).toBeLessThan(400);
  });
});

describe("defaultRunner", () => {
  it("captures stdout from a successful command", async () => {
    const result = await defaultRunner.run("node", ["-e", 'process.stdout.write("hi")']);
    expect(result.stdout).toBe("hi");
    expect(result.code).toBe(0);
  });

  it("rejects with ExecError on non-zero exit", async () => {
    await expect(
      defaultRunner.run("node", ["-e", 'process.stderr.write("boom"); process.exit(7)']),
    ).rejects.toMatchObject({
      name: "ExecError",
      stderr: "boom",
      code: 7,
    });
  });
});
