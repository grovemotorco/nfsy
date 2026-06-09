/**
 * examples/serve.ts
 *
 * Starts the NFSv3 server only — no kernel mount. Useful on Windows and for
 * poking the wire protocol directly. The server binds to 127.0.0.1 on an
 * ephemeral port (or the one you pass as the first argument) and prints a
 * `mount_nfs` / `mount.nfs` command you can run in another terminal.
 *
 *   node examples/serve.ts               # ephemeral port
 *   node examples/serve.ts 20049         # pinned port
 */

import { MemoryProvider, NfsServer } from "../src/index.ts";

const port = Number.parseInt(process.argv[2] ?? "0", 10);

const provider = new MemoryProvider({
  initial: {
    "hello.txt": "hi from @grovemotorco/nfs\n",
    "notes/README.md": "# Example workspace\n",
    "notes/todo.md": "- write tests\n- ship it\n",
  },
});

const server = new NfsServer(provider, {
  port,
  logger: {
    error: (m, meta) => console.error("[nfs]", m, meta ?? ""),
    warn: (m, meta) => console.warn("[nfs]", m, meta ?? ""),
    info: (m, meta) => console.info("[nfs]", m, meta ?? ""),
  },
});

const addr = await server.start();
const mountPoint = `${process.env.HOME ?? "/tmp"}/nfs-demo`;

console.log(`NFS server listening on ${addr.host}:${addr.port}`);
console.log("");
console.log("To mount from another terminal:");
console.log("  macOS (mount onto a user-owned directory; no elevation needed):");
console.log(`    mkdir -p ${mountPoint}`);
console.log(
  `    /sbin/mount_nfs -o locallocks,vers=3,tcp,rsize=1048576,wsize=1048576,actimeo=1,noresvport,port=${addr.port},mountport=${addr.port} ${addr.host}:/ ${mountPoint}`,
);
console.log("  Linux (run this from a shell that already holds mount privileges):");
console.log(`    mkdir -p ${mountPoint}`);
console.log(
  `    mount -t nfs -o vers=3,tcp,nolock,rsize=1048576,wsize=1048576,actimeo=1,port=${addr.port},mountport=${addr.port} ${addr.host}:/ ${mountPoint}`,
);
console.log("");
console.log("Unmount when done (Linux requires mount privileges):");
console.log(`  umount ${mountPoint}`);
console.log("");
console.log("If mount_nfs prints 'Operation not permitted', the mountpoint is not");
console.log("owned by your user. Pick a fresh user-owned path rather than escalating:");
console.log(`  stat -f '%Su:%Sg' ${mountPoint}   # macOS`);
console.log(`  mkdir -p "$HOME/nfs-demo-clean"    # use this as the mountpoint instead`);
console.log("");
console.log("Press Ctrl-C to stop the server.");

const shutdown = async (signal: NodeJS.Signals): Promise<void> => {
  console.log(`\n[${signal}] stopping server...`);
  await server.stop();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
