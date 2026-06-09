# Bench

NFS RPC benchmark harness. Compares per-scenario latency for the
`@grovemotorco/nfs` server running under different JS runtimes.

## Run

```bash
# Both runtimes (default; skips one if its binary is missing)
vp run bench

# Node only
node bench/run.ts --runtime node

# Bun only
bun bench/run.ts --runtime bun

# Add an in-process baseline (no spawn)
node bench/run.ts --in-process

# Save full report
node bench/run.ts --json .bench-results/nfs-rpc.json
```

`run.ts` orchestrates the comparison: it spawns `bench/server-worker.ts`
under each requested runtime, connects an in-process `NfsTestClient`, and
times the same set of scenarios per server. The orchestrator runtime
doesn't matter — it's the worker we're measuring.

## Tunables

| Env                           | Default | Effect                        |
| ----------------------------- | ------: | ----------------------------- |
| `NFS_BENCH_ITERATIONS`        |      50 | Timed iterations per scenario |
| `NFS_BENCH_WARMUP_ITERATIONS` |       5 | Untimed warmup iterations     |

## Scenarios

| Scenario          | What it measures                               |
| ----------------- | ---------------------------------------------- |
| `mount`           | MOUNT v3 MNT round-trip                        |
| `lookup`          | NFSPROC3_LOOKUP for a known child              |
| `getattr`         | NFSPROC3_GETATTR on a cached file handle       |
| `read-128k`       | NFSPROC3_READ of a 128 KiB extent              |
| `write-128k`      | NFSPROC3_WRITE (FILE_SYNC) of a 128 KiB extent |
| `readdirplus-100` | NFSPROC3_READDIRPLUS of a 100-entry directory  |
| `create-remove`   | CREATE + REMOVE pair on the root export        |
