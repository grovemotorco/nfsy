import { statusFromError } from "../../errors.ts";
import { writeSuccessReplyHeader } from "../../rpc/types.ts";
import type { FileAttributes, FileId } from "../../provider/types.ts";
import type { XdrReader } from "../../xdr/reader.ts";
import type { XdrWriter } from "../../xdr/writer.ts";
import { writeWccData } from "../attrs.ts";
import {
  NFS3_OK,
  NFS3ERR_ISDIR,
  NFS3ERR_NOENT,
  NFS3ERR_NOTDIR,
  NFS3ERR_ROFS,
  NFS3ERR_STALE,
} from "../types.ts";
import {
  type NfsContext,
  isWritable,
  readFilename,
  readHandleOptional,
  rethrowIfDecodeError,
} from "./_shared.ts";

/**
 * NFSPROC3_REMOVE — targets regular files / symlinks only. Returns
 * NFS3ERR_ISDIR when the named child is a directory.
 */
export async function handleRemove(
  writer: XdrWriter,
  xid: number,
  reader: XdrReader,
  ctx: NfsContext,
): Promise<void> {
  return removeCore(writer, xid, reader, ctx, "file");
}

/**
 * NFSPROC3_RMDIR — targets directories only. Returns NFS3ERR_NOTDIR
 * when the named child is not a directory.
 */
export async function handleRmdir(
  writer: XdrWriter,
  xid: number,
  reader: XdrReader,
  ctx: NfsContext,
): Promise<void> {
  return removeCore(writer, xid, reader, ctx, "dir");
}

async function removeCore(
  writer: XdrWriter,
  xid: number,
  reader: XdrReader,
  ctx: NfsContext,
  target: "file" | "dir",
): Promise<void> {
  const { id: dirId, status: dirStatus } = readHandleOptional(reader, ctx);
  let name: string;
  try {
    name = readFilename(reader);
  } catch (err) {
    rethrowIfDecodeError(err);
    writeSuccessReplyHeader(writer, xid);
    writer.writeUint32(statusFromError(err));
    writeWccData(writer, null, null);
    return;
  }

  writeSuccessReplyHeader(writer, xid);
  if (dirId === null) {
    writer.writeUint32(dirStatus);
    writeWccData(writer, null, null);
    return;
  }
  let preDir: FileAttributes | null;
  try {
    preDir = await ctx.provider.getattr(dirId);
  } catch (err) {
    writer.writeUint32(statusFromError(err));
    writeWccData(writer, null, null);
    return;
  }
  if (!preDir) {
    writer.writeUint32(NFS3ERR_STALE);
    writeWccData(writer, null, null);
    return;
  }
  if (preDir.type !== "directory") {
    writer.writeUint32(NFS3ERR_NOTDIR);
    writeWccData(writer, preDir, preDir);
    return;
  }
  if (!isWritable(ctx)) {
    writer.writeUint32(NFS3ERR_ROFS);
    writeWccData(writer, preDir, preDir);
    return;
  }

  // Resolve the child so we can reject type-mismatched requests up front.
  let childId: FileId | null = null;
  try {
    childId = await ctx.provider.lookup(dirId, name);
  } catch (err) {
    writer.writeUint32(statusFromError(err));
    writeWccData(writer, preDir, preDir);
    return;
  }
  if (childId === null) {
    writer.writeUint32(NFS3ERR_NOENT);
    writeWccData(writer, preDir, preDir);
    return;
  }
  let childAttrs: FileAttributes | null;
  try {
    childAttrs = await ctx.provider.getattr(childId);
  } catch (err) {
    writer.writeUint32(statusFromError(err));
    writeWccData(writer, preDir, preDir);
    return;
  }
  if (!childAttrs) {
    writer.writeUint32(NFS3ERR_NOENT);
    writeWccData(writer, preDir, preDir);
    return;
  }
  if (target === "file" && childAttrs.type === "directory") {
    writer.writeUint32(NFS3ERR_ISDIR);
    writeWccData(writer, preDir, preDir);
    return;
  }
  if (target === "dir" && childAttrs.type !== "directory") {
    writer.writeUint32(NFS3ERR_NOTDIR);
    writeWccData(writer, preDir, preDir);
    return;
  }

  // A file vanishing invalidates any buffered UNSTABLE writes for it —
  // replaying them after the delete would recreate content against a
  // possibly-reused fileId.
  ctx.writeCache.invalidate(childId);

  let ok = false;
  try {
    ok = await ctx.provider.remove(dirId, name);
  } catch (err) {
    const postDir = await ctx.provider.getattr(dirId).catch(() => null);
    writer.writeUint32(statusFromError(err));
    writeWccData(writer, preDir, postDir);
    return;
  }
  const postDir = await ctx.provider.getattr(dirId).catch(() => null);
  if (!ok) {
    writer.writeUint32(NFS3ERR_NOENT);
    writeWccData(writer, preDir, postDir);
    return;
  }
  writer.writeUint32(NFS3_OK);
  writeWccData(writer, preDir, postDir);
}
