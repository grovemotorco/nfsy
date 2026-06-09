/**
 * exec.ts — promise wrapper around `node:child_process.execFile`.
 *
 * Captures stdout/stderr as strings, surfaces non-zero exit codes through
 * a typed `ExecError` rather than a generic NodeJS.ErrnoException, and
 * supports a configurable timeout that signals the process before rejecting.
 *
 * Used by every platform-specific mount/unmount call. The implementation
 * is intentionally tiny and dependency-free so the mount-helper module
 * can be tested via a `Runner` interface without spinning up real
 * subprocesses.
 */

import { execFile } from "node:child_process";

export interface ExecOptions {
  /** Timeout in ms before the process is killed and the call rejects. */
  timeoutMs?: number;
  /** Pass-through env. Default: inherit. */
  env?: NodeJS.ProcessEnv;
}

export interface ExecResult {
  stdout: string;
  stderr: string;
  code: number;
  signal: NodeJS.Signals | null;
}

export class ExecError extends Error {
  readonly stdout: string;
  readonly stderr: string;
  readonly code: number;
  readonly signal: NodeJS.Signals | null;

  constructor(args: {
    command: string;
    stdout: string;
    stderr: string;
    code: number;
    signal: NodeJS.Signals | null;
  }) {
    super(
      `${args.command} exited with code ${args.code}${args.signal ? ` (signal ${args.signal})` : ""}: ${truncate(args.stderr || args.stdout)}`,
    );
    this.name = "ExecError";
    this.stdout = args.stdout;
    this.stderr = args.stderr;
    this.code = args.code;
    this.signal = args.signal;
  }
}

/**
 * Runner abstracts process invocation so tests can drop in a fake without
 * spawning real subprocesses. The default runner uses `execFile`.
 */
export interface Runner {
  run(command: string, args: readonly string[], options?: ExecOptions): Promise<ExecResult>;
}

export const defaultRunner: Runner = {
  run(command, args, options = {}) {
    return new Promise((resolve, reject) => {
      const child = execFile(
        command,
        args,
        {
          timeout: options.timeoutMs ?? 0,
          env: options.env ?? process.env,
          maxBuffer: 4 * 1024 * 1024,
        },
        (err, stdout, stderr) => {
          const stdoutStr = stdout.toString();
          const stderrStr = stderr.toString();

          if (err) {
            const code =
              typeof (err as NodeJS.ErrnoException & { code?: unknown }).code === "number"
                ? (err as NodeJS.ErrnoException & { code: number }).code
                : -1;
            const signal =
              ((err as NodeJS.ErrnoException & { signal?: NodeJS.Signals }).signal ?? null) || null;
            reject(
              new ExecError({
                command: `${command} ${args.join(" ")}`.trim(),
                stdout: stdoutStr,
                stderr: stderrStr,
                code,
                signal,
              }),
            );
            return;
          }
          resolve({ stdout: stdoutStr, stderr: stderrStr, code: 0, signal: null });
        },
      );

      // Best-effort double-check on timeout: execFile sets `killed` but
      // doesn't always reach the callback path on macOS for SIGKILL.
      child.on("error", (err) => {
        reject(
          new ExecError({
            command: `${command} ${args.join(" ")}`.trim(),
            stdout: "",
            stderr: err.message,
            code: -1,
            signal: null,
          }),
        );
      });
    });
  },
};

function truncate(s: string, max = 240): string {
  const trimmed = s.trim();
  if (trimmed.length <= max) return trimmed;
  return `${trimmed.slice(0, max)}…`;
}
