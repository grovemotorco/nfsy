# @grovemotorco/nfs

Zero-dependency NFSv3 + MOUNT v3 server for Node. Mount a virtual filesystem
on macOS or Linux without `rpcbind`.

The package implements the subset of [RFC 1813][rfc1813] (NFS v3) and
[RFC 5531][rfc5531] (ONC RPC v2) required to serve a loopback mount to a
real kernel client. Storage is pluggable via a small `FileSystemProvider`
interface — the package itself has no opinions about your backend.

[rfc1813]: https://datatracker.ietf.org/doc/html/rfc1813
[rfc5531]: https://datatracker.ietf.org/doc/html/rfc5531

- **Zero runtime dependencies.** Pure Node stdlib.
- **Node 25+.** ESM-only, TypeScript types shipped in `dist/`.
- **No `rpcbind`.** Server advertises its own port; the mount helper passes
  `port=` / `mountport=` directly to `mount_nfs` / `mount -t nfs`.
- **Pluggable storage.** Implement `FileSystemProvider` to mount anything:
  in-memory fixtures, an HTTP API, a database, a remote service — whatever
  you can model as a tree of files and directories.

## Install

```bash
npm install @grovemotorco/nfs
```

## Quick start

```ts
import { MemoryProvider, mountAdapter } from "@grovemotorco/nfs";

const provider = new MemoryProvider({
  initial: { "hello.txt": "hi", "dir/a.txt": "A" },
});

const handle = await mountAdapter({
  provider,
  mountPoint: "/tmp/nfs-demo",
  installSignals: true, // graceful Ctrl-C unmount
});

// ... use the kernel mount at handle.mountPoint ...

await handle.release();
```

See [`examples/`](./examples/README.md) for runnable demos:

- `memfs.ts` — the smallest possible hello-world (≈30 LOC)
- `serve.ts` — server only, no kernel mount (works on Windows too)
- `mount.ts` — full end-to-end mount with `onChange` logging

## When things go wrong

The darwin mount adapter defaults to hard semantics to match production NFS
behaviour. That means a daemon that dies without unmounting leaves the kernel
retrying forever, which can hang Finder, editors, or `ls`. Two escape hatches:

- **Prefer soft mounts for dev and tests.** Pass `mountOptions: { mode: 'soft' }`
  to `mountAdapter()` — adds `soft,timeo=50,retrans=2,deadtimeout=10` so a
  dead daemon is marked dead within ~10s and `umount -f` works. `examples/mount.ts`
  and the integration test helper already do this.
- **Reclaim a wedged mount.** If a mount is stuck, click "Disconnect All" in
  Finder's "Server connections interrupted" dialog, or run
  `diskutil unmount force <mountpoint>`. On Linux: `umount -l <mountpoint>`.

## Building blocks

The package exposes both the high-level adapter and every layer underneath
so callers can mix and match:

| Surface                          | What it does                                                        |
| -------------------------------- | ------------------------------------------------------------------- |
| `mountAdapter()`                 | Server + reclaim + mount + PID file + signal handlers, in one call  |
| `NfsServer`                      | Pure TCP NFSv3 / MOUNT v3 listener; no kernel mount required        |
| `mount()` / `unmount()`          | Platform-aware `mount.nfs` / `mount_nfs` invocation                 |
| `mountDarwin()` / `mountLinux()` | Per-platform helpers with explicit options                          |
| `reclaimStaleMount()`            | PID liveness + force-unmount for orphaned prior mounts              |
| `installSignalHandlers()`        | SIGINT / SIGTERM → graceful unmount + clean exit                    |
| `MemoryProvider`                 | Reference in-memory `FileSystemProvider`                            |
| `HandleCache`                    | Optional bounded LRU `fileId ↔ path` map for tree-walking providers |
| `WriteBuffer`                    | Per-file coalescing buffer for UNSTABLE writes                      |
| `FlushManager`                   | Debounced background flusher with retry + dedupe                    |

## RFC 1813 conformance notes

The server implements the NFSv3 + MOUNT v3 wire protocol per RFC 1813. Two
intentional deviations are worth calling out for downstream consumers:

- **AUTH_SYS credentials are parsed but discarded.** The server validates the
  credential body (rejecting malformed AUTH_SYS as `AUTH_BADCRED`) and then
  treats every authenticated request as the same principal. RFC 1813 §3.3.4
  expects ACCESS bits to reflect the per-user permission decision; we instead
  derive bits from the provider's coarse `read-only` / `read-write` capability.
  This matches a single-tenant, loopback-export deployment posture (akin to
  `mapall=root`). If you bind the server to anything other than localhost or
  expect multi-user semantics, do **not** use this server as-is.
- **MOUNT v3 mount list is not tracked.** `MOUNTPROC3_DUMP` always returns an
  empty list and `UMNT` / `UMNTALL` are no-ops. The list is purely
  informational (consumed by `showmount -a`) and has no protocol consequence;
  client-side lifecycle is handled by the mount helper.

## Tests

```bash
vp test                                      # unit + provider + acceptance + conformance
NFS_INTEGRATION=1 vp test tests/integration  # gated real loopback mount
```

The integration test requires `mount_nfs` (macOS) or `mount.nfs` (Linux from
an environment with mount privileges). On unsupported platforms it skips
silently.

## macOS setup

Loopback NFS mounts are treated as network volumes on macOS, so GUI editors
need per-app permission even when the shell can already read the mount.

If VS Code or Cursor shows the mount as empty:

1. Open `System Settings → Privacy & Security → Files and Folders`.
2. Enable `Network Volumes` for the editor you are using.
3. Fully quit the editor (`⌘Q`) and relaunch it.

Notes:

- Grants are per app. VS Code and Cursor must be approved separately.
- If the editor is still quarantined or running outside `/Applications`,
  move it first so the permission grant sticks.
- File-watcher events are not guaranteed on NFS. Use polling or server-side
  notifications if you need reliable reactivity.

## License

MIT © Grove Motor Co
