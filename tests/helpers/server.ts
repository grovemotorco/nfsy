/**
 * Test-server bootstrap: spin up an `NfsServer` + `MemoryProvider`, open a
 * `NfsTestClient`, perform `MOUNTPROC3_MNT '/'` to obtain the root file
 * handle, and return everything the test needs.
 *
 *   const env = await startTestServer({ initial: { 'a.txt': 'hi' } })
 *   try {
 *     const lookup = await env.client.lookup(env.rootFh, 'a.txt')
 *     ...
 *   } finally {
 *     await env.cleanup()
 *   }
 *
 * One TCP connection per env. Tests that need multiple connections can call
 * `NfsTestClient.connect(env.host, env.port)` themselves.
 */

import { type MemoryProviderOptions, MemoryProvider } from "../../src/provider/memory-provider.ts";
import { type NfsServerOptions, NfsServer } from "../../src/server.ts";
import { MNT3_OK } from "../../src/mount/types.ts";
import { NfsTestClient } from "./client.ts";

export interface TestEnv {
  /** The provider backing the server. */
  provider: MemoryProvider;
  /** The running server. */
  server: NfsServer;
  /** Bound host. */
  host: string;
  /** Bound port. */
  port: number;
  /** Connected NFS client (already mounted). */
  client: NfsTestClient;
  /** Root directory file handle (returned by MOUNTPROC3_MNT). */
  rootFh: Uint8Array;
  /** Tear down: close the client, stop the server. Idempotent. */
  cleanup(): Promise<void>;
}

export interface StartTestServerOptions {
  provider?: MemoryProviderOptions;
  /** Optional `NfsServer` overrides. Tests almost never need this. */
  server?: NfsServerOptions;
  /** Skip the MOUNTPROC3_MNT bootstrap; rootFh will be a zero-length array. */
  skipMount?: boolean;
}

export async function startTestServer(options: StartTestServerOptions = {}): Promise<TestEnv> {
  const provider = new MemoryProvider(options.provider);
  const server = new NfsServer(provider, { port: 0, ...options.server });
  const addr = await server.start();
  const client = await NfsTestClient.connect(addr.host, addr.port);

  let rootFh: Uint8Array = new Uint8Array(0);
  if (!options.skipMount) {
    const mnt = await client.mount("/");
    if (mnt.status !== MNT3_OK || !mnt.fileHandle) {
      client.close();
      await server.stop();
      throw new Error(`MOUNTPROC3_MNT '/' failed: status=${mnt.status}`);
    }
    rootFh = mnt.fileHandle;
  }

  let cleaned = false;
  const cleanup = async (): Promise<void> => {
    if (cleaned) return;
    cleaned = true;
    try {
      client.close();
    } catch {
      // best-effort
    }
    await server.stop();
  };

  return {
    provider,
    server,
    host: addr.host,
    port: addr.port,
    client,
    rootFh,
    cleanup,
  };
}

/**
 * Convenience wrapper that handles cleanup automatically.
 *
 *   await withTestServer({ provider: { initial: ... } }, async (env) => {
 *     const r = await env.client.getattr(env.rootFh)
 *     expect(r.status).toBe(NFS3_OK)
 *   })
 */
export async function withTestServer<T>(
  options: StartTestServerOptions,
  fn: (env: TestEnv) => Promise<T>,
): Promise<T> {
  const env = await startTestServer(options);
  try {
    return await fn(env);
  } finally {
    await env.cleanup();
  }
}
