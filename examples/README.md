# `@grovemotorco/nfs` — Examples

Runnable demos for poking the package end-to-end. Source `.ts` files run
directly under plain Node — no build step, no separate TS runner.

## `memfs.ts` — smallest end-to-end mount

The shortest hello-world: instantiate `MemoryProvider`, call `mountAdapter`,
wait on Ctrl-C. macOS and Linux only.

```bash
node examples/memfs.ts ~/nfs-demo
```

## `serve.ts` — server only

Starts the NFSv3 TCP listener on an ephemeral port (or the one you pass)
without attempting a kernel mount. Useful on Windows and for inspecting
wire traffic with `tcpdump`, `wireshark`, or a hand-written client.

```bash
node examples/serve.ts
node examples/serve.ts 20049   # pin the port

# Or via vp script:
vp run example:serve
```

The script prints the full `mount_nfs` / `mount.nfs` command you can run
in another terminal to actually mount it. Ctrl-C stops the server.

## `mount.ts` — full end-to-end loopback mount with onChange

Starts the server, mounts it into a directory you choose, installs SIGINT /
SIGTERM handlers so Ctrl-C unmounts cleanly, and logs every provider
mutation via `onChange`. macOS and Linux only.

```bash
node examples/mount.ts ~/nfs-demo

# Or via vp script:
vp run example:mount ~/nfs-demo
```

While it's running, poke it from another terminal:

```bash
ls ~/nfs-demo
cat ~/nfs-demo/hello.txt
echo 'new content' > ~/nfs-demo/hello.txt
mkdir ~/nfs-demo/fresh
mv ~/nfs-demo/hello.txt ~/nfs-demo/fresh/hi.txt
```

Every mutation fires an `onChange` event, which the example logs. That's
the same callback any sync-oriented provider would consume.

## Recovering from a stuck mount

If the example dies without unmounting (kill -9, crash, panic, etc.), the
kernel will keep the mount attached. Recover with:

```bash
# macOS (no elevation required for a user-owned mountpoint)
umount -f ~/nfs-demo
# or
diskutil unmount force ~/nfs-demo

# Linux — run from a shell that holds mount privileges
umount -f ~/nfs-demo
```

Next time you run `examples/mount.ts` on the same path, the adapter's
`reclaimStaleMount` step will detect the orphan and clean it up before
mounting again.

## Notes

- `MemoryProvider` is the reference implementation. Swap it for your own
  `FileSystemProvider` to loopback-mount a different backend.
