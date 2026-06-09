/**
 * run.ts — node-vs-bun NFS RPC benchmark.
 *
 * Spawns `bench/server-worker.ts` under `node` and (if available) `bun`,
 * runs the same scenarios against both, and prints a side-by-side report.
 *
 * Flags:
 *   --json <path>   Write the full report as JSON to <path>.
 *   --runtime n,b   Comma-separated subset of {node, bun}. Default: both.
 *   --in-process    Also include an in-process baseline run.
 *   --node <path>   Override the `node` binary path.
 *   --bun  <path>   Override the `bun` binary path.
 *
 * Env:
 *   NFS_BENCH_ITERATIONS         (default 50)
 *   NFS_BENCH_WARMUP_ITERATIONS  (default 5)
 */

import { spawnSync } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";

import {
  type BenchRuntime,
  type BenchServer,
  createBenchScenarios,
  startInProcessBenchServer,
  startWorkerBenchServer,
} from "./fixture.ts";

interface ScenarioResult {
  server: string;
  runtime: BenchServer["runtime"];
  scenario: string;
  iterations: number;
  totalMs: number;
  meanMs: number;
  minMs: number;
  maxMs: number;
  opsPerSecond: number;
}

interface BenchmarkReport {
  generatedAt: string;
  iterations: number;
  warmupIterations: number;
  results: ScenarioResult[];
}

const iterations = numberFromEnv("NFS_BENCH_ITERATIONS", 50);
const warmupIterations = numberFromEnv("NFS_BENCH_WARMUP_ITERATIONS", 5);
const jsonPath = optionValue("--json");
const includeInProcess = flagPresent("--in-process");

const requested = parseRuntimeList(optionValue("--runtime"));
const nodeBin = optionValue("--node") ?? "node";
const bunBin = optionValue("--bun") ?? "bun";

const targets: Array<{ runtime: BenchRuntime; command: string }> = [];
if (requested.has("node")) {
  if (which(nodeBin)) {
    targets.push({ runtime: "node", command: nodeBin });
  } else {
    console.warn(`[bench] '${nodeBin}' not found on PATH — skipping node target`);
  }
}
if (requested.has("bun")) {
  if (which(bunBin)) {
    targets.push({ runtime: "bun", command: bunBin });
  } else {
    console.warn(`[bench] '${bunBin}' not found on PATH — skipping bun target`);
  }
}

if (targets.length === 0 && !includeInProcess) {
  console.error("[bench] no runtimes available; pass --in-process or install node/bun.");
  process.exit(1);
}

const servers: BenchServer[] = [];
try {
  if (includeInProcess) {
    servers.push(await startInProcessBenchServer());
  }
  for (const target of targets) {
    servers.push(
      await startWorkerBenchServer({ runtime: target.runtime, command: target.command }),
    );
  }

  const results: ScenarioResult[] = [];
  for (const server of servers) {
    for (const scenario of createBenchScenarios(server)) {
      for (let i = 0; i < warmupIterations; i++) await scenario.run();

      const samples: number[] = [];
      for (let i = 0; i < iterations; i++) {
        const started = performance.now();
        await scenario.run();
        samples.push(performance.now() - started);
      }

      const totalMs = samples.reduce((sum, sample) => sum + sample, 0);
      const meanMs = totalMs / samples.length;
      results.push({
        server: server.name,
        runtime: server.runtime,
        scenario: scenario.name,
        iterations,
        totalMs,
        meanMs,
        minMs: Math.min(...samples),
        maxMs: Math.max(...samples),
        opsPerSecond: 1000 / meanMs,
      });
    }
  }

  const report: BenchmarkReport = {
    generatedAt: new Date().toISOString(),
    iterations,
    warmupIterations,
    results,
  };

  printReport(report);
  if (jsonPath) {
    await fs.mkdir(path.dirname(jsonPath), { recursive: true });
    await fs.writeFile(jsonPath, `${JSON.stringify(report, null, 2)}\n`);
    console.log(`\nBenchmark report written to ${jsonPath}`);
  }
} finally {
  await Promise.allSettled(servers.map((server) => server.cleanup()));
}

function printReport(report: BenchmarkReport): void {
  console.log(
    `NFS RPC benchmark (${report.iterations} iterations, ${report.warmupIterations} warmup)`,
  );
  console.log("");
  console.log(
    [
      "runtime".padEnd(11),
      "scenario".padEnd(18),
      "mean ms".padStart(10),
      "min ms".padStart(10),
      "max ms".padStart(10),
      "ops/sec".padStart(10),
    ].join("  "),
  );
  console.log("-".repeat(78));
  for (const result of report.results) {
    console.log(
      [
        result.server.padEnd(11),
        result.scenario.padEnd(18),
        result.meanMs.toFixed(3).padStart(10),
        result.minMs.toFixed(3).padStart(10),
        result.maxMs.toFixed(3).padStart(10),
        result.opsPerSecond.toFixed(1).padStart(10),
      ].join("  "),
    );
  }

  printComparison(report.results);
}

function printComparison(results: ScenarioResult[]): void {
  const node = results.filter((r) => r.runtime === "node");
  const bun = results.filter((r) => r.runtime === "bun");
  if (node.length === 0 || bun.length === 0) return;

  const byScenario = new Map<string, { node?: ScenarioResult; bun?: ScenarioResult }>();
  for (const r of node) byScenario.set(r.scenario, { ...byScenario.get(r.scenario), node: r });
  for (const r of bun) byScenario.set(r.scenario, { ...byScenario.get(r.scenario), bun: r });

  console.log("");
  console.log("node vs bun (lower mean is better; ratio = bun mean / node mean)");
  console.log("-".repeat(60));
  console.log(
    [
      "scenario".padEnd(18),
      "node ms".padStart(10),
      "bun ms".padStart(10),
      "ratio".padStart(8),
      "winner".padStart(10),
    ].join("  "),
  );
  for (const [scenario, pair] of byScenario) {
    if (!pair.node || !pair.bun) continue;
    const ratio = pair.bun.meanMs / pair.node.meanMs;
    const winner = ratio < 1 ? "bun" : ratio > 1 ? "node" : "tie";
    console.log(
      [
        scenario.padEnd(18),
        pair.node.meanMs.toFixed(3).padStart(10),
        pair.bun.meanMs.toFixed(3).padStart(10),
        ratio.toFixed(2).padStart(8),
        winner.padStart(10),
      ].join("  "),
    );
  }
}

function parseRuntimeList(raw: string | undefined): Set<BenchRuntime> {
  if (!raw) return new Set<BenchRuntime>(["node", "bun"]);
  const out = new Set<BenchRuntime>();
  for (const part of raw.split(",").map((s) => s.trim())) {
    if (part === "node" || part === "bun") out.add(part);
    else throw new Error(`--runtime: unknown runtime '${part}'`);
  }
  return out;
}

function which(command: string): boolean {
  if (path.isAbsolute(command)) {
    try {
      return spawnSync(command, ["--version"], { stdio: "ignore" }).status === 0;
    } catch {
      return false;
    }
  }
  const probe = spawnSync(process.platform === "win32" ? "where" : "command", ["-v", command], {
    stdio: "ignore",
    shell: true,
  });
  return probe.status === 0;
}

function optionValue(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  if (index === -1) return undefined;
  const value = process.argv[index + 1];
  if (!value || value.startsWith("--")) {
    throw new Error(`${name} requires a value`);
  }
  return value;
}

function flagPresent(name: string): boolean {
  return process.argv.includes(name);
}

function numberFromEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return parsed;
}
