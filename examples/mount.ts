/**
 * examples/mount.ts
 *
 * End-to-end demo: builds a MemoryProvider, starts the NFSv3 server, mounts
 * it at the directory you pass on the command line, installs SIGINT/SIGTERM
 * handlers that unmount cleanly, and then blocks.
 *
 *   node examples/mount.ts ~/nfs-demo
 *
 * While it's running, poke it from another terminal:
 *   ls  ~/nfs-demo
 *   cat ~/nfs-demo/hello.txt
 *   echo 'new content' > ~/nfs-demo/hello.txt
 *   mkdir ~/nfs-demo/fresh
 *   mv ~/nfs-demo/hello.txt ~/nfs-demo/fresh/hi.txt
 *
 * Ctrl-C to unmount and exit. If the process ever dies without unmounting,
 * run `umount -f <path>` (or `diskutil unmount force` on macOS) to recover.
 */

import { mkdirSync } from "node:fs";
import { resolve } from "node:path";

import { MemoryProvider, detectPlatform, mountAdapter } from "../src/index.ts";

const mountPointArg = process.argv[2];
if (!mountPointArg) {
  console.error("Usage: node examples/mount.ts <mount-point>");
  process.exit(1);
}

if (detectPlatform() === "unsupported") {
  console.error(`NFS mount is not supported on ${process.platform}.`);
  console.error("Try examples/serve.ts instead — the server works everywhere.");
  process.exit(1);
}

const mountPoint = resolve(mountPointArg);
mkdirSync(mountPoint, { recursive: true });

const provider = new MemoryProvider({
  initial: {
    "hello.txt": "hi from @grovemotorco/nfs\n",
    "notes/README.md": "# Example workspace\n",
    "notes/todo.md": "- write tests\n- ship it\n",
  },
});

provider.onChange((event) => {
  const parts = [`[onChange] ${event.type}`, `fileId=${event.fileId}`];
  if (event.parentDirId !== undefined) parts.push(`parent=${event.parentDirId}`);
  if (event.name !== undefined) parts.push(`name=${event.name}`);
  if (event.fromName !== undefined) parts.push(`fromName=${event.fromName}`);
  console.log(parts.join(" "));
});

console.log(`Mounting MemoryProvider at ${mountPoint}`);
const handle = await mountAdapter({
  provider,
  mountPoint,
  serverOptions: { port: 0 },
  // Soft mode: if this example process dies without unmounting (crash,
  // kill -9, OOM), macOS marks the mount dead within ~10s instead of
  // hanging Finder on a hard-mount retry loop.
  mountOptions: { mode: "soft" },
  installSignals: true,
  logger: {
    error: (m) => console.error("[nfs]", m),
    info: (m) => console.info("[nfs]", m),
  },
});

console.log(`Mounted on ${handle.address.host}:${handle.address.port}`);
console.log(`PID file: ${handle.pidLocation.path}`);
console.log("");
console.log("Try:");
console.log(`  ls ${mountPoint}`);
console.log(`  cat ${mountPoint}/hello.txt`);
console.log(`  echo 'updated' > ${mountPoint}/hello.txt`);
console.log(`  mv ${mountPoint}/hello.txt ${mountPoint}/renamed.txt`);
console.log("");
console.log("Ctrl-C to unmount. installSignals handles graceful shutdown.");

// Keep the process alive — installSignals handlers will tear down on exit.
await new Promise<void>(() => {
  // never resolve; the signal handlers terminate the process
});
