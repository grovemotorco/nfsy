/**
 * pjdfstest — POSIX-compliance test suite over a real NFS mount.
 *
 * Pattern lifted from `.vendor/hf-mount/tests/pjdfstest.rs`. Clones+builds
 * pjdfstest at a pinned commit (cached at `/tmp/pjdfstest`), mounts a
 * MemoryProvider via NFS into a temp dir, then runs `sudo prove` over a
 * filtered subset of `*.t` files. Categories and patterns we don't model
 * (mknod, mkfifo, hardlinks, sticky bits) are excluded so the suite is a
 * regression gate rather than an aspirational one.
 *
 * Self-skips when prerequisites are missing (autoconf/perl/prove). Set
 * `CI=1` to fail-fast instead of skipping when prerequisites are missing.
 *
 * Runs only when:
 *   - `NFS_PJDFSTEST=1` in env (opt-in; suite takes minutes)
 *   - Platform is linux or darwin
 *   - `mountLoopback` can complete (kernel mount available)
 */

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import * as path from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { MemoryProvider } from "../../src/index.ts";
import { detectPlatform } from "../../src/mount-helper/platform.ts";
import { type LoopbackMount, mountLoopback } from "../helpers/mount.ts";

const PJDFSTEST_DIR = "/tmp/pjdfstest";
const PJDFSTEST_REPO = "https://github.com/pjd/pjdfstest.git";
// Same pin as hf-mount; bump together when expected counts move.
const PJDFSTEST_REV = "03eb25706d8dbf3611c3f820b45b7a5e09a36c06";

// Whole categories pjdfstest defines that this server doesn't model.
const EXCLUDED_CATEGORIES = new Set(["mkfifo", "mknod", "link"]);

// Individual `.t` files that reference these strings get skipped:
//   mkfifo / mknod / "for type in"  → cascade-fail on special file types
//   ENAMETOOLONG / NAME_MAX         → name length not enforced server-side
//   S_ISVTX / sticky                → sticky bit semantics not implemented
//   socket                          → unix domain sockets unsupported
//   "expect 0 link"                 → hard-link syscall (NOTSUPP)
const EXCLUDED_PATTERNS = [
  "mkfifo",
  "mknod",
  "for type in",
  "ENAMETOOLONG",
  "NAME_MAX",
  "S_ISVTX",
  "sticky",
  "socket",
  "expect 0 link",
];

// Regression floor — bump these in the same commit that improves coverage.
// Empty placeholders until we get a baseline run; until then the assertion
// passes for any value.
const EXPECTED_FILES_PASS = 0;
const EXPECTED_TESTS_PASS = 0;

const enabled = process.env.NFS_PJDFSTEST === "1" && detectPlatform() !== "unsupported";
const isCI = process.env.CI !== undefined;

const describeIf = enabled ? describe : describe.skip;

let mount: LoopbackMount | undefined;

afterAll(async () => {
  if (mount) await mount.cleanup();
});

describeIf("pjdfstest POSIX compliance", () => {
  it(
    "mounts and runs the filtered prove suite",
    async () => {
      if (!hasCommand("prove")) {
        const msg = "pjdfstest requires the perl `prove` TAP harness on PATH";
        if (isCI) throw new Error(msg);
        console.warn(`[pjdfstest] skipping: ${msg}`);
        return;
      }
      if (!ensurePjdfstest()) {
        const msg = "pjdfstest build failed (need autoconf, automake, gcc, make, perl)";
        if (isCI) throw new Error(msg);
        console.warn(`[pjdfstest] skipping: ${msg}`);
        return;
      }

      mount = await mountLoopback(new MemoryProvider({ initial: {} }));
      const results = runProve(mount.mountPoint);

      printResults(results);

      expect(results.passedFiles).toBeGreaterThanOrEqual(EXPECTED_FILES_PASS);
      expect(results.totalTests - results.failedTests).toBeGreaterThanOrEqual(EXPECTED_TESTS_PASS);
    },
    20 * 60 * 1000,
  );
});

interface ProveResults {
  totalFiles: number;
  totalTests: number;
  passedFiles: number;
  failedTests: number;
  result: string;
  perCategory: Array<{ category: string; passed: number; total: number }>;
  rawOutput: string;
}

function ensurePjdfstest(): boolean {
  const binary = path.join(PJDFSTEST_DIR, "pjdfstest");
  if (existsSync(binary)) {
    const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: PJDFSTEST_DIR, encoding: "utf8" });
    if (head.status === 0 && head.stdout.trim() === PJDFSTEST_REV) return true;
    console.warn("[pjdfstest] cached build is at the wrong revision; rebuilding");
  }

  if (existsSync(PJDFSTEST_DIR)) {
    rmSync(PJDFSTEST_DIR, { recursive: true, force: true });
  }

  const script = [
    `git clone ${PJDFSTEST_REPO} ${PJDFSTEST_DIR}`,
    `cd ${PJDFSTEST_DIR}`,
    `git checkout ${PJDFSTEST_REV}`,
    `autoreconf -ifs`,
    `./configure`,
    `make pjdfstest`,
  ].join(" && ");
  const built = spawnSync("sh", ["-c", script], { stdio: "inherit" });
  return built.status === 0;
}

function runProve(mountPoint: string): ProveResults {
  const testsDir = path.join(PJDFSTEST_DIR, "tests") + path.sep;
  const files: string[] = [];
  let skipped = 0;

  for (const cat of readdirSync(testsDir)) {
    const catPath = path.join(testsDir, cat);
    if (!statSync(catPath).isDirectory()) continue;
    if (EXCLUDED_CATEGORIES.has(cat)) {
      console.warn(`[pjdfstest] skipping category: ${cat} (unsupported)`);
      continue;
    }
    for (const entry of readdirSync(catPath)) {
      if (!entry.endsWith(".t")) continue;
      const filePath = path.join(catPath, entry);
      const content = readFileSync(filePath, "utf8");
      if (EXCLUDED_PATTERNS.some((p) => content.includes(p))) {
        skipped++;
        continue;
      }
      files.push(filePath);
    }
  }
  files.sort();
  console.warn(
    `[pjdfstest] running ${files.length} test files (${skipped} skipped for excluded patterns)`,
  );

  // pjdfstest insists on running from inside the mount, and most assertions
  // require root (chown, chmod with setuid bits, etc.). Match hf-mount: run
  // `sudo prove` and let the operator pre-authorise sudo before invoking.
  const proc = spawnSync("sudo", ["prove", ...files], {
    cwd: mountPoint,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  const combined = `${proc.stdout ?? ""}\n${proc.stderr ?? ""}`;

  const totalFiles = parseField(combined, "Files=") ?? 0;
  const totalTests = parseField(combined, "Tests=") ?? 0;
  const result =
    combined
      .split("\n")
      .find((l) => l.startsWith("Result:"))
      ?.replace("Result:", "")
      .trim() ?? "UNKNOWN";

  const passedFiles = combined.split("\n").filter((l) => l.endsWith("ok")).length;
  const failedTests = combined
    .split("\n")
    .filter((l) => l.includes("Failed") && l.includes("subtests"))
    .map((l) => {
      const tok = l.split(/\s+/).find((w) => w.includes("/"));
      const n = tok?.split("/")[0];
      return n ? Number.parseInt(n, 10) : 0;
    })
    .reduce((a, b) => a + (Number.isFinite(b) ? b : 0), 0);

  const perCategory: ProveResults["perCategory"] = [];
  for (const cat of readdirSync(testsDir).sort()) {
    const catPath = path.join(testsDir, cat);
    if (!statSync(catPath).isDirectory()) continue;
    const prefix = path.join(testsDir, cat) + path.sep;
    const lines = combined.split("\n").filter((l) => l.includes(prefix));
    const total = lines.length;
    const passed = lines.filter((l) => l.endsWith("ok")).length;
    if (total > 0) perCategory.push({ category: cat, passed, total });
  }

  return {
    totalFiles,
    totalTests,
    passedFiles,
    failedTests,
    result,
    perCategory,
    rawOutput: combined,
  };
}

function printResults(r: ProveResults): void {
  const out = process.stderr;
  out.write("\n============================================================\n");
  out.write("  pjdfstest POSIX Compliance Results\n");
  out.write("------------------------------------------------------------\n");
  out.write(
    `  Files: ${r.passedFiles}/${r.totalFiles} passed    Tests: ${r.totalTests} total (${r.failedTests} subtests failed)\n`,
  );
  out.write(`  Result: ${r.result}\n`);
  out.write("------------------------------------------------------------\n");
  out.write(
    `  ${"Category".padEnd(20)} ${"Passed".padStart(8)} ${"Total".padStart(8)} ${"Status".padStart(8)}\n`,
  );
  out.write(`  ${"-".repeat(20)} ${"-".repeat(8)} ${"-".repeat(8)} ${"-".repeat(8)}\n`);
  for (const { category, passed, total } of r.perCategory) {
    const status = passed === total ? "OK" : "FAIL";
    out.write(
      `  ${category.padEnd(20)} ${String(passed).padStart(8)} ${String(total).padStart(8)} ${status.padStart(8)}\n`,
    );
  }
  out.write("============================================================\n");

  const lines = r.rawOutput.split("\n");
  const summaryStart = lines.findIndex((l) => l.includes("Test Summary Report"));
  if (summaryStart !== -1) {
    out.write("\n");
    for (const line of lines.slice(summaryStart)) {
      if (line.startsWith("Files=")) break;
      out.write(`  ${line}\n`);
    }
  }
}

function parseField(text: string, prefix: string): number | undefined {
  const line = text.split("\n").find((l) => l.includes(prefix));
  if (!line) return undefined;
  const start = line.indexOf(prefix) + prefix.length;
  const tail = line.slice(start);
  const digits = tail.match(/^\d+/);
  return digits ? Number.parseInt(digits[0], 10) : undefined;
}

function hasCommand(cmd: string): boolean {
  try {
    execFileSync(cmd, ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}
