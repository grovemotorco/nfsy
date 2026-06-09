import { spawnSync } from "node:child_process";

import { describe, expect, it } from "vitest";

import { runSmokeScenarios, startInProcessBenchServer, startWorkerBenchServer } from "./fixture.ts";

const hasBun = (() => {
  try {
    return spawnSync("bun", ["--version"], { stdio: "ignore" }).status === 0;
  } catch {
    return false;
  }
})();

describe("NFS RPC benchmark harness", () => {
  it("runs every scenario in-process", async () => {
    const server = await startInProcessBenchServer();
    try {
      await runSmokeScenarios(server);
      expect(server.port).toBeGreaterThan(0);
    } finally {
      await server.cleanup();
    }
  });

  it("runs every scenario against a node worker", async () => {
    const server = await startWorkerBenchServer({ runtime: "node" });
    try {
      await runSmokeScenarios(server);
      expect(server.port).toBeGreaterThan(0);
    } finally {
      await server.cleanup();
    }
  }, 30_000);

  it.skipIf(!hasBun)(
    "runs every scenario against a bun worker",
    async () => {
      const server = await startWorkerBenchServer({ runtime: "bun" });
      try {
        await runSmokeScenarios(server);
        expect(server.port).toBeGreaterThan(0);
      } finally {
        await server.cleanup();
      }
    },
    30_000,
  );
});
