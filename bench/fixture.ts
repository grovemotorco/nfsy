/**
 * fixture.ts — shared bench scenarios and server bootstrappers.
 *
 * Two ways to obtain a `BenchServer`:
 *
 *   - `startInProcessBenchServer()` — runs `NfsServer` in the orchestrator's
 *     own runtime. Useful for a single-runtime baseline run.
 *   - `startWorkerBenchServer({ runtime })` — spawns `bench/server-worker.ts`
 *     under `node` or `bun`. The TCP client stays in the orchestrator's
 *     runtime, so latency you observe is dominated by the server's RPC
 *     decode + handler + encode loop running under the chosen runtime.
 */

import { spawn } from "node:child_process";
import { once } from "node:events";
import * as path from "node:path";
import * as readline from "node:readline";
import { fileURLToPath } from "node:url";

import { MemoryProvider, NfsServer } from "../src/index.ts";
import { NFS3_OK, STABLE_FILE_SYNC } from "../src/nfs/types.ts";
import { NfsTestClient, ZERO_VERIFIER } from "../tests/helpers/client.ts";

export type BenchRuntime = "node" | "bun";

export interface BenchServer {
  name: string;
  runtime: BenchRuntime | "in-process";
  host: string;
  port: number;
  client: NfsTestClient;
  rootFh: Uint8Array;
  readFh: Uint8Array;
  writeFh: Uint8Array;
  cleanup(): Promise<void>;
}

export interface BenchScenario {
  name: string;
  run(): Promise<void>;
}

export interface WorkerOptions {
  runtime: BenchRuntime;
  /** Override the binary path; defaults to `runtime` resolved on PATH. */
  command?: string;
}

const readPayload = deterministicBytes(256 * 1024);
const writePayload = deterministicBytes(128 * 1024);
const benchDir = path.dirname(fileURLToPath(import.meta.url));
const workerEntry = path.join(benchDir, "server-worker.ts");

type FixtureProcess = ReturnType<typeof spawn>;

export function benchInitialFiles(): Record<string, Uint8Array | string> {
  const initial: Record<string, Uint8Array | string> = {
    "read.bin": readPayload,
    "write.bin": deterministicBytes(128 * 1024),
  };
  for (let i = 0; i < 100; i++) {
    initial[`entries/file-${i.toString().padStart(3, "0")}.txt`] = `entry ${i}\n`;
  }
  return initial;
}

export async function startInProcessBenchServer(): Promise<BenchServer> {
  const provider = new MemoryProvider({ initial: benchInitialFiles() });
  const server = new NfsServer(provider, { port: 0 });
  const addr = await server.start();
  const client = await NfsTestClient.connect(addr.host, addr.port);
  const handles = await mountAndResolveHandles(client);

  return {
    name: "in-process",
    runtime: "in-process",
    host: addr.host,
    port: addr.port,
    client,
    ...handles,
    async cleanup() {
      client.close();
      await server.stop();
    },
  };
}

export async function startWorkerBenchServer(options: WorkerOptions): Promise<BenchServer> {
  const command = options.command ?? options.runtime;
  const child = spawn(command, [workerEntry], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, NODE_NO_WARNINGS: "1" },
  });
  const stderr: string[] = [];
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => stderr.push(chunk));

  const ready = await readReadyLine(child, stderr, command);
  const client = await NfsTestClient.connect(ready.host, ready.port);
  const handles = await mountAndResolveHandles(client);

  return {
    name: options.runtime,
    runtime: options.runtime,
    host: ready.host,
    port: ready.port,
    client,
    ...handles,
    async cleanup() {
      client.close();
      await stopChild(child);
    },
  };
}

export function createBenchScenarios(server: BenchServer): BenchScenario[] {
  let createCounter = 0;

  return [
    {
      name: "mount",
      async run() {
        const result = await server.client.mount("/");
        assertStatus(server.name, "mount", result.status);
      },
    },
    {
      name: "lookup",
      async run() {
        const result = await server.client.lookup(server.rootFh, "read.bin");
        assertStatus(server.name, "lookup", result.status);
      },
    },
    {
      name: "getattr",
      async run() {
        const result = await server.client.getattr(server.readFh);
        assertStatus(server.name, "getattr", result.status);
      },
    },
    {
      name: "read-128k",
      async run() {
        const result = await server.client.read(server.readFh, 0n, writePayload.length);
        assertStatus(server.name, "read-128k", result.status);
        if (result.count !== writePayload.length) {
          throw new Error(`${server.name}/read-128k returned ${result.count} bytes`);
        }
      },
    },
    {
      name: "write-128k",
      async run() {
        const result = await server.client.write(
          server.writeFh,
          0n,
          writePayload,
          STABLE_FILE_SYNC,
        );
        assertStatus(server.name, "write-128k", result.status);
        if (result.count !== writePayload.length) {
          throw new Error(`${server.name}/write-128k wrote ${result.count} bytes`);
        }
      },
    },
    {
      name: "readdirplus-100",
      async run() {
        const result = await server.client.readdirplus(
          server.rootFh,
          0n,
          ZERO_VERIFIER,
          4096,
          16384,
        );
        assertStatus(server.name, "readdirplus-100", result.status);
        if (!result.entries?.length) {
          throw new Error(`${server.name}/readdirplus-100 returned no entries`);
        }
      },
    },
    {
      name: "create-remove",
      async run() {
        const name = `bench-created-${server.name}-${createCounter++}.txt`;
        const created = await server.client.create(server.rootFh, name, {
          mode: "unchecked",
          attrs: { mode: 0o644 },
        });
        assertStatus(server.name, "create-remove create", created.status);
        const removed = await server.client.remove(server.rootFh, name);
        assertStatus(server.name, "create-remove remove", removed.status);
      },
    },
  ];
}

export async function runSmokeScenarios(server: BenchServer): Promise<void> {
  for (const scenario of createBenchScenarios(server)) {
    await scenario.run();
  }
}

async function mountAndResolveHandles(
  client: NfsTestClient,
): Promise<Pick<BenchServer, "rootFh" | "readFh" | "writeFh">> {
  const mount = await client.mount("/");
  assertStatus("server", "mount bootstrap", mount.status);
  if (!mount.fileHandle) throw new Error("mount bootstrap did not return a root file handle");

  const read = await client.lookup(mount.fileHandle, "read.bin");
  assertStatus("server", "lookup read.bin", read.status);
  if (!read.fileHandle) throw new Error("lookup read.bin did not return a file handle");

  const write = await client.lookup(mount.fileHandle, "write.bin");
  assertStatus("server", "lookup write.bin", write.status);
  if (!write.fileHandle) throw new Error("lookup write.bin did not return a file handle");

  return { rootFh: mount.fileHandle, readFh: read.fileHandle, writeFh: write.fileHandle };
}

function assertStatus(server: string, scenario: string, status: number): void {
  if (status !== NFS3_OK) {
    throw new Error(`${server}/${scenario} failed with NFS status ${status}`);
  }
}

async function readReadyLine(
  child: FixtureProcess,
  stderr: string[],
  command: string,
): Promise<{ host: string; port: number }> {
  if (!child.stdout) throw new Error(`${command} worker stdout was not piped`);
  const rl = readline.createInterface({ input: child.stdout });
  let exited = false;
  const onExit = (): void => {
    exited = true;
    rl.close();
  };
  child.once("exit", onExit);

  try {
    for await (const line of rl) {
      const parsed = JSON.parse(line) as { host?: unknown; port?: unknown };
      if (typeof parsed.host === "string" && typeof parsed.port === "number") {
        child.removeListener("exit", onExit);
        return { host: parsed.host, port: parsed.port };
      }
      throw new Error(`${command} worker printed invalid ready line: ${line}`);
    }
  } finally {
    rl.close();
  }

  if (exited) {
    throw new Error(`${command} worker exited before ready\n${stderr.join("")}`);
  }
  throw new Error(`${command} worker closed stdout before ready\n${stderr.join("")}`);
}

async function stopChild(child: FixtureProcess): Promise<void> {
  if (child.exitCode !== null || child.killed) return;
  child.kill("SIGTERM");
  const timeout = setTimeout(() => child.kill("SIGKILL"), 2_000);
  try {
    await once(child, "exit");
  } finally {
    clearTimeout(timeout);
  }
}

function deterministicBytes(length: number): Uint8Array {
  const out = new Uint8Array(length);
  for (let i = 0; i < out.length; i++) out[i] = (i * 31 + 7) & 0xff;
  return out;
}
