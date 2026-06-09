/**
 * NfsError — thrown from handlers/providers to signal a specific NFS3ERR.
 *
 * The dispatcher catches NfsError and writes the appropriate WCC reply.
 * Any other thrown error becomes NFS3ERR_SERVERFAULT.
 */

import { NFS3ERR_SERVERFAULT } from "./nfs/types.ts";

export class NfsError extends Error {
  override readonly name = "NfsError";
  readonly status: number;

  constructor(status: number, message?: string) {
    super(message ?? `NFS error ${status}`);
    this.status = status;
  }
}

export function statusFromError(err: unknown): number {
  if (err instanceof NfsError) return err.status;
  // Providers may throw plain `Error` subclasses with a numeric `.status`
  // to surface specific NFS3ERR codes without importing this module.
  if (err && typeof err === "object" && "status" in err) {
    const s = (err as { status: unknown }).status;
    if (typeof s === "number" && Number.isFinite(s)) return s;
  }
  return NFS3ERR_SERVERFAULT;
}
