/**
 * examples/memfs.ts
 *
 * The smallest possible end-to-end mount: in-memory provider, kernel mount,
 * Ctrl-C unmounts cleanly. macOS and Linux only.
 *
 *   node examples/memfs.ts ~/nfs-demo
 */

import { mkdirSync } from "node:fs";
import { resolve } from "node:path";

import { MemoryProvider, mountAdapter } from "../src/index.ts";

const mountPointArg = process.argv[2];
if (!mountPointArg) {
  console.error("Usage: node examples/memfs.ts <mount-point>");
  process.exit(1);
}

const mountPoint = resolve(mountPointArg);
mkdirSync(mountPoint, { recursive: true });

const provider = new MemoryProvider({
  initial: { "hello.txt": "hi from @grovemotorco/nfs\n" },
});

const handle = await mountAdapter({
  provider,
  mountPoint,
  mountOptions: { mode: "soft" },
  installSignals: true,
});

console.log(`Mounted at ${handle.mountPoint}. Ctrl-C to unmount.`);

await new Promise<void>(() => {
  // signal handlers terminate the process
});
