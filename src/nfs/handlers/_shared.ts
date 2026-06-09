/**
 * Shared helpers for NFS procedure handlers.
 */

import { NfsError } from "../../errors.ts";
import type {
  FileAttributes,
  FileId,
  FileSystemProvider,
  NfsTime,
  SetAttr,
  WriteStability,
} from "../../provider/types.ts";
import type { FileHandleCodec } from "../../file-handle.ts";
import type { WriteCache } from "../../write/cache.ts";
import { XdrError, type XdrReader } from "../../xdr/reader.ts";
import {
  NAME_MAX,
  NFS3ERR_ACCES,
  NFS3ERR_BADHANDLE,
  NFS3ERR_INVAL,
  NFS3ERR_NAMETOOLONG,
  NFS3ERR_STALE,
  STABLE_DATA_SYNC,
  STABLE_FILE_SYNC,
  STABLE_UNSTABLE,
} from "../types.ts";

export interface NfsContext {
  provider: FileSystemProvider;
  fileHandle: FileHandleCodec;
  /**
   * Server-owned buffer for UNSTABLE writes. Drained before any stable
   * WRITE / COMMIT / truncate on the same file so the provider always sees
   * a coherent, ordered byte stream.
   */
  writeCache: WriteCache;
}

export const ZERO_VERIFIER = new Uint8Array(8);
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: false });

/**
 * Read a file handle. Returns the decoded fileId, or — when the handle is
 * unusable — the NFS3ERR status the caller should surface: BADHANDLE for
 * malformed wire bytes, STALE for a prior-generation handle.
 */
export type ReadHandleResult = { id: FileId; status: null } | { id: null; status: number };

export function readHandleOptional(reader: XdrReader, ctx: NfsContext): ReadHandleResult {
  const fh = reader.readVarOpaque(64);
  const decoded = ctx.fileHandle.decode(fh);
  if (decoded.kind === "ok") return { id: decoded.id, status: null };
  return { id: null, status: decoded.kind === "bad" ? NFS3ERR_BADHANDLE : NFS3ERR_STALE };
}

export function readFilename(reader: XdrReader): string {
  const raw = reader.readVarOpaque(NAME_MAX + 1);
  if (raw.length > NAME_MAX) throw new NfsError(NFS3ERR_NAMETOOLONG);
  const name = UTF8_DECODER.decode(raw);
  validateFilename(name);
  return name;
}

export function validateFilename(name: string): void {
  // RFC 1813 §3.2: "The filename must not be null nor may it be the null
  // string. The server should return the error, NFS3ERR_ACCES, if it
  // receives such a filename."
  if (name.length === 0) throw new NfsError(NFS3ERR_ACCES, "empty filename");
  if (name.length > NAME_MAX) throw new NfsError(NFS3ERR_NAMETOOLONG);
  if (name.includes("/")) throw new NfsError(NFS3ERR_INVAL, "filename contains slash");
  if (name.includes("\0")) throw new NfsError(NFS3ERR_INVAL, "filename contains NUL");
}

export function readSetAttr(reader: XdrReader): SetAttr {
  const attrs: SetAttr = {};
  if (reader.readBool()) attrs.mode = reader.readUint32();
  if (reader.readBool()) attrs.uid = reader.readUint32();
  if (reader.readBool()) attrs.gid = reader.readUint32();
  if (reader.readBool()) attrs.size = reader.readUint64();

  // time_how: 0 DONT_CHANGE | 1 SET_TO_SERVER_TIME | 2 SET_TO_CLIENT_TIME
  const atimeHow = reader.readUint32();
  if (atimeHow === 1) attrs.atime = "server-time";
  else if (atimeHow === 2) attrs.atime = readNfsTime(reader);

  const mtimeHow = reader.readUint32();
  if (mtimeHow === 1) attrs.mtime = "server-time";
  else if (mtimeHow === 2) attrs.mtime = readNfsTime(reader);

  return attrs;
}

export function readNfsTime(reader: XdrReader): NfsTime {
  return { seconds: reader.readUint32(), nseconds: reader.readUint32() };
}

export function readSattrGuard(reader: XdrReader): NfsTime | undefined {
  const present = reader.readBool();
  return present ? readNfsTime(reader) : undefined;
}

export function isWritable(ctx: NfsContext): boolean {
  return ctx.provider.capabilities === "read-write";
}

/**
 * Best-effort getattr for supplementary attrs (WCC pre/post, per-entry attrs
 * in READDIRPLUS, etc.) where `null` is a legitimate wire value and a
 * backend fault should degrade silently rather than fail the surrounding
 * procedure.
 *
 * Do NOT use this as the primary fact check for a procedure (e.g. "can we
 * resolve this handle?"). Call `provider.getattr(id)` directly in those
 * paths and translate exceptions into a procedure-shaped SERVERFAULT reply.
 */
export async function tryGetAttr(ctx: NfsContext, id: FileId): Promise<FileAttributes | null> {
  try {
    return await ctx.provider.getattr(id);
  } catch {
    return null;
  }
}

export function stableHowToInt(s: WriteStability): number {
  return s === "file-sync"
    ? STABLE_FILE_SYNC
    : s === "data-sync"
      ? STABLE_DATA_SYNC
      : STABLE_UNSTABLE;
}

export function ensure8Bytes(v: Uint8Array): Uint8Array {
  if (v.length === 8) return v;
  const out = new Uint8Array(8);
  out.set(v.subarray(0, Math.min(8, v.length)));
  return out;
}

export function rethrowIfDecodeError(err: unknown): void {
  if (err instanceof XdrError) throw err;
}

/**
 * Flush any buffered UNSTABLE writes for `fileId` through the provider as
 * FILE_SYNC. Must run before any stable WRITE, COMMIT, or size-changing
 * SETATTR so the provider sees every acked byte in arrival order.
 *
 * Returns:
 *   - `true`  if the drain completed (including the no-op "nothing pending")
 *   - `false` if the provider reported the handle as unknown mid-flush
 *     (i.e. a chunk write returned null). Callers should surface STALE.
 *
 * Thrown errors propagate so callers can map them to NFS status (via
 * `statusFromError`); this helper deliberately does not swallow them.
 */
export async function drainWriteCache(ctx: NfsContext, fileId: FileId): Promise<boolean> {
  const pending = ctx.writeCache.take(fileId);
  if (pending.length === 0) return true;
  for (const { offset, data } of pending) {
    const result = await ctx.provider.write(fileId, offset, data, "file-sync");
    if (!result) return false;
  }
  return true;
}
