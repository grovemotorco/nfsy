/**
 * Acceptance — SYMLINK + READLINK (RFC 1813 §3.3.10, §3.3.5).
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { NF3LNK, NFS3_OK, NFS3ERR_INVAL } from "../../src/nfs/types.ts";
import { type TestEnv, startTestServer } from "../helpers/server.ts";

describe("Acceptance — SYMLINK + READLINK", () => {
  let env: TestEnv;

  beforeEach(async () => {
    env = await startTestServer({ provider: { initial: { "a.txt": "hello" } } });
  });

  afterEach(async () => {
    await env.cleanup();
  });

  it("SYMLINK then READLINK round-trips the target text verbatim", async () => {
    const c = await env.client.symlink(env.rootFh, "lnk", "../somewhere/else");
    expect(c.status).toBe(NFS3_OK);
    expect(c.attrs?.type).toBe(NF3LNK);
    const r = await env.client.readlink(c.fileHandle!);
    expect(r.status).toBe(NFS3_OK);
    expect(r.target).toBe("../somewhere/else");
  });

  it("READLINK on a regular file returns INVAL", async () => {
    const fh = (await env.client.lookup(env.rootFh, "a.txt")).fileHandle!;
    const r = await env.client.readlink(fh);
    expect(r.status).toBe(NFS3ERR_INVAL);
  });

  it("SYMLINK with a multi-byte UTF-8 target round-trips intact", async () => {
    const target = "../目标/路径/é.md";
    const c = await env.client.symlink(env.rootFh, "utf8.lnk", target);
    expect(c.status).toBe(NFS3_OK);
    const r = await env.client.readlink(c.fileHandle!);
    expect(r.target).toBe(target);
  });

  it("SYMLINK / READLINK round-trip a target larger than 4096 bytes", async () => {
    const target = `../${"nested/".repeat(700)}target.md`;
    expect(new TextEncoder().encode(target).length).toBeGreaterThan(4096);
    const c = await env.client.symlink(env.rootFh, "long.lnk", target);
    expect(c.status).toBe(NFS3_OK);
    const r = await env.client.readlink(c.fileHandle!);
    expect(r.status).toBe(NFS3_OK);
    expect(r.target).toBe(target);
  });
});
