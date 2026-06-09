# NFS v3 conformance tests

This directory pins down the **on-the-wire** behavior of `@grovemotorco/nfs`
against [RFC 1813 — NFS Version 3 Protocol][rfc1813] and
[RFC 5531 — Open Network Computing RPC Version 2][rfc5531]. Each `it(...)`
block opens with an `// RFC 1813 §X.Y.Z` (or `// RFC 5531 §…`) cite so a
reviewer can audit "spec section → file/line" in one hop.

[rfc1813]: https://datatracker.ietf.org/doc/html/rfc1813
[rfc5531]: https://datatracker.ietf.org/doc/html/rfc5531

## File layout

| File                           | RFC sections covered                                                              |
| ------------------------------ | --------------------------------------------------------------------------------- |
| `rpc-envelope.test.ts`         | RFC 5531 §9, §11 — RPC envelope, version negotiation, dispatch errors, auth_stat  |
| `procedures-mount.test.ts`     | RFC 1813 Appendix I §5.2.0–5.2.5 — full MOUNT v3 surface                          |
| `procedures-data.test.ts`      | RFC 1813 §3.3.6 READ, §3.3.7 WRITE, §3.3.21 COMMIT                                |
| `procedures-namespace.test.ts` | RFC 1813 §3.3.3 LOOKUP + §3.3.8–§3.3.15 (CREATE through LINK)                     |
| `procedures-attrs.test.ts`     | RFC 1813 §3.3.1 GETATTR, §3.3.2 SETATTR, §3.3.4 ACCESS, §3.3.5 READLINK           |
| `procedures-readdir.test.ts`   | RFC 1813 §3.3.16 READDIR + §3.3.17 READDIRPLUS — pagination, BAD_COOKIE, TOOSMALL |
| `procedures-fsinfo.test.ts`    | RFC 1813 §3.3.18 FSSTAT, §3.3.19 FSINFO, §3.3.20 PATHCONF                         |
| `file-handle.test.ts`          | RFC 1813 §2.3 fhandle3 — length cap, BADHANDLE vs STALE, round-trip               |
| `wcc.test.ts`                  | RFC 1813 §2.6.4 wcc_data — present in BOTH success and failure replies            |

## How they work

Every test uses `NfsTestClient` (see [`tests/helpers/client.ts`][client])
talking over TCP to a real `NfsServer` backed by `MemoryProvider`. Pure
userspace, no kernel mount required. The whole suite runs in <1s.

[client]: ../helpers/client.ts

## Intentional non-conformance

Two RFC procedures are intentionally not implemented. The wire-shape is
still conformant — the procedures return `NFS3ERR_NOTSUPP` with the
spec-mandated reply body — but a client should not expect them to work.

| Procedure                  | Status            | Why                                                                                    |
| -------------------------- | ----------------- | -------------------------------------------------------------------------------------- |
| `NFSPROC3_LINK` (§3.3.15)  | `NFS3ERR_NOTSUPP` | Hardlinks are not modelled. `FSF3_LINK` is also not advertised in `FSINFO.properties`. |
| `NFSPROC3_MKNOD` (§3.3.11) | `NFS3ERR_NOTSUPP` | Device files / FIFOs / sockets are out of scope for a virtual-filesystem server.       |

Auth is also non-conformant by design: `AUTH_SYS` credentials are parsed
(rejecting malformed bodies as `AUTH_BADCRED`) but then discarded — every
authenticated request is treated as a single principal. See the package
README's "RFC 1813 conformance notes" section for the full caveat.

## Why a custom in-process client?

The package ships a small NFS v3 + MOUNT v3 client at
`tests/helpers/client.ts` built on the package's own XDR + RPC primitives.
Compared to the alternatives:

| Tool                                                       | Type                                      | Verdict                                                                                                                                                                                                 |
| ---------------------------------------------------------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **In-process TS client** _(this package)_                  | Pure userspace                            | **Recommended for CI.** Zero deps, deterministic, sub-second, runs on every platform.                                                                                                                   |
| OS `mount.nfs` / `mount_nfs`                               | Real kernel client                        | **Recommended for local dev / nightly.** Best end-to-end coverage; not portable, requires mount privileges on Linux, will hang Finder if a daemon dies. Used by the gated `tests/integration/` F-suite. |
| [`libnfs`](https://github.com/sahlberg/libnfs) (C)         | Battle-tested NFSv3 client + CLI          | Not recommended. Adds a native dep; the kernel client already covers interop.                                                                                                                           |
| [`pynfs`](https://github.com/joeblew99/pynfs)              | Python NFSv4 test suite                   | Not recommended for v3 work. Project is sleepy.                                                                                                                                                         |
| [`go-nfs-client`](https://github.com/vmware/go-nfs-client) | Go NFSv3 client                           | Not recommended. Adds Go toolchain for marginal coverage.                                                                                                                                               |
| Property-based fuzzing (`fast-check`)                      | Random byte strings → XDR/handle decoders | Optional follow-up. Useful for guaranteeing malformed input always becomes GARBAGE_ARGS / BADHANDLE rather than an unhandled exception.                                                                 |

The decision tree we follow:

- **CI default** (`vp test` with no env vars): the in-process suite covers
  every procedure and every error path the server actually implements.
  Hermetic, fast, runs on Linux/macOS/Windows alike.
- **Local dev or pre-release** (`NFS_INTEGRATION=1 vp test tests/integration`):
  adds the F-suite which mounts a real loopback NFS volume on macOS / Linux
  and exercises the kernel client against the same `MemoryProvider`. Catches
  any divergence between our XDR shape and what real clients want.
- **Nightly**: same as local dev. Adding a `libnfs`-based cross-validator
  has been considered and rejected — the kernel client already validates
  what matters.

## Adding a new conformance test

1. Find the RFC section that motivates it. If you can't cite a section,
   the test probably belongs in `tests/acceptance/` or the C-suite under
   `src/nfs/handlers.test.ts`.
2. Pick the file whose section range covers it (or add a new file if you
   need a new bucket).
3. Use `startTestServer({ provider: { initial: ... } })` to bootstrap, then
   drive the procedure via `env.client.<method>(...)`. For RPC-envelope or
   malformed-input tests, use `env.client.callRaw({ ... })` to bypass the
   typed methods.
4. Lead the `it(...)` block with `RFC 1813 §X.Y.Z — <what>` so the audit
   trail stays scannable.
5. Assert at least one wire-level fact (status, length, cookie, …) so a
   regression in the encoder surfaces here.
