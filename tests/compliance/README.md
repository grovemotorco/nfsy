# Compliance

External test suites that exercise the server through a real kernel mount.

## pjdfstest — POSIX compliance

Mounts a `MemoryProvider` over NFS, then runs a filtered subset of the
[pjdfstest][pjdfstest] POSIX-compliance suite inside the mountpoint via
`prove`. Mirrors the harness in `.vendor/hf-mount/tests/pjdfstest.rs`.

[pjdfstest]: https://github.com/pjd/pjdfstest

### Run

```bash
vp run test:pjdfstest
```

The script sets both `NFS_INTEGRATION=1` (kernel mount required) and
`NFS_PJDFSTEST=1` (this suite is opt-in). Total wall time is several minutes.

### Prerequisites

- macOS or Linux (the integration mount helper skips otherwise)
- `prove` (perl TAP harness — bundled with most perl installs)
- `autoconf`, `automake`, `gcc`, `make`, `perl` for the first-time build
- `sudo` access — pjdfstest needs root for `chown`, setuid bits, etc.

The first run clones pjdfstest into `/tmp/pjdfstest` at a pinned revision
(`PJDFSTEST_REV` in the test) and builds the helper binary. Subsequent runs
reuse the cache as long as `git rev-parse HEAD` still matches.

When prerequisites are missing the test self-skips locally and hard-fails
when `CI=1`.

### What's filtered

POSIX features the server doesn't model are excluded so the suite is a
regression gate, not an aspirational one:

- Categories: `mkfifo`, `mknod`, `link`
- Patterns inside individual `.t` files: `mkfifo`, `mknod`, `for type in`,
  `ENAMETOOLONG`, `NAME_MAX`, `S_ISVTX`, `sticky`, `socket`, `expect 0 link`

Bump `EXPECTED_FILES_PASS` / `EXPECTED_TESTS_PASS` in lockstep with any
change that improves coverage so regressions trip the assertions.

### Output

The test prints an `=====`-delimited table to stderr that mirrors the
hf-mount layout, so the same CI commenter (`awk '/^=====*$/ ...'`) can
ingest it without reformatting.
