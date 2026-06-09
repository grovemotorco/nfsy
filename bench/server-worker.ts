/**
 * server-worker.ts — long-lived bench server for the runtime comparator.
 *
 * Loaded by `run.ts` via `node bench/server-worker.ts` or
 * `bun bench/server-worker.ts`. Boots an `NfsServer` against the bench
 * fixture, prints a single JSON `{host,port}` line on stdout, then idles
 * until SIGTERM.
 */

import { MemoryProvider, NfsServer } from "../src/index.ts";
import { benchInitialFiles } from "./fixture.ts";

const provider = new MemoryProvider({ initial: benchInitialFiles() });
const server = new NfsServer(provider, { port: 0 });
const addr = await server.start();

process.stdout.write(`${JSON.stringify({ host: addr.host, port: addr.port })}\n`);

let stopping = false;
const stop = async (): Promise<void> => {
  if (stopping) return;
  stopping = true;
  await server.stop();
  process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);

await new Promise<void>(() => {
  // hold the event loop open
});
