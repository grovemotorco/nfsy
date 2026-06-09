import { statusFromError } from "../../errors.ts";
import type { FileAttributes, FileId } from "../../provider/types.ts";
import { writeSuccessReplyHeader } from "../../rpc/types.ts";
import type { XdrReader } from "../../xdr/reader.ts";
import type { XdrWriter } from "../../xdr/writer.ts";
import { writeWccData } from "../attrs.ts";
import { NFS3_OK, NFS3ERR_NOENT, NFS3ERR_NOTDIR, NFS3ERR_ROFS, NFS3ERR_STALE } from "../types.ts";
import {
  type NfsContext,
  drainWriteCache,
  isWritable,
  readFilename,
  readHandleOptional,
  rethrowIfDecodeError,
  tryGetAttr,
} from "./_shared.ts";

export async function handleRename(
  writer: XdrWriter,
  xid: number,
  reader: XdrReader,
  ctx: NfsContext,
): Promise<void> {
  const { id: fromDirId, status: fromStatus } = readHandleOptional(reader, ctx);
  let fromName: string;
  try {
    fromName = readFilename(reader);
  } catch (err) {
    rethrowIfDecodeError(err);
    writeSuccessReplyHeader(writer, xid);
    writer.writeUint32(statusFromError(err));
    writeWccData(writer, null, null);
    writeWccData(writer, null, null);
    return;
  }
  const { id: toDirId, status: toStatus } = readHandleOptional(reader, ctx);
  let toName: string;
  try {
    toName = readFilename(reader);
  } catch (err) {
    rethrowIfDecodeError(err);
    writeSuccessReplyHeader(writer, xid);
    writer.writeUint32(statusFromError(err));
    writeWccData(writer, null, null);
    writeWccData(writer, null, null);
    return;
  }

  writeSuccessReplyHeader(writer, xid);
  if (fromDirId === null || toDirId === null) {
    // If either handle is malformed, surface BADHANDLE; otherwise STALE.
    writer.writeUint32(fromStatus ?? toStatus ?? NFS3ERR_STALE);
    writeWccData(writer, null, null);
    writeWccData(writer, null, null);
    return;
  }
  let preFrom: FileAttributes | null;
  let preTo: FileAttributes | null;
  try {
    [preFrom, preTo] = await Promise.all([
      ctx.provider.getattr(fromDirId),
      ctx.provider.getattr(toDirId),
    ]);
  } catch (err) {
    writer.writeUint32(statusFromError(err));
    writeWccData(writer, null, null);
    writeWccData(writer, null, null);
    return;
  }
  if (!preFrom || !preTo) {
    writer.writeUint32(NFS3ERR_STALE);
    writeWccData(writer, preFrom, preFrom);
    writeWccData(writer, preTo, preTo);
    return;
  }
  if (preFrom.type !== "directory" || preTo.type !== "directory") {
    writer.writeUint32(NFS3ERR_NOTDIR);
    writeWccData(writer, preFrom, preFrom);
    writeWccData(writer, preTo, preTo);
    return;
  }
  if (!isWritable(ctx)) {
    writer.writeUint32(NFS3ERR_ROFS);
    writeWccData(writer, preFrom, preFrom);
    writeWccData(writer, preTo, preTo);
    return;
  }

  // Resolve the source so we can flush any buffered UNSTABLE writes before
  // the rename promotes the file. Without this, editor "atomic save" patterns
  // (write .tmp UNSTABLE → rename over real name → COMMIT) would promote a
  // stale/empty base under the destination name.
  let sourceId: FileId | null = null;
  try {
    sourceId = await ctx.provider.lookup(fromDirId, fromName);
  } catch (err) {
    const postFrom = await tryGetAttr(ctx, fromDirId);
    const postTo = await tryGetAttr(ctx, toDirId);
    writer.writeUint32(statusFromError(err));
    writeWccData(writer, preFrom, postFrom);
    writeWccData(writer, preTo, postTo);
    return;
  }
  if (sourceId === null) {
    writer.writeUint32(NFS3ERR_NOENT);
    writeWccData(writer, preFrom, preFrom);
    writeWccData(writer, preTo, preTo);
    return;
  }
  try {
    const drained = await drainWriteCache(ctx, sourceId);
    if (!drained) {
      writer.writeUint32(NFS3ERR_STALE);
      writeWccData(writer, preFrom, preFrom);
      writeWccData(writer, preTo, preTo);
      return;
    }
  } catch (err) {
    const postFrom = await tryGetAttr(ctx, fromDirId);
    const postTo = await tryGetAttr(ctx, toDirId);
    writer.writeUint32(statusFromError(err));
    writeWccData(writer, preFrom, postFrom);
    writeWccData(writer, preTo, postTo);
    return;
  }

  let ok = false;
  try {
    ok = await ctx.provider.rename(fromDirId, fromName, toDirId, toName);
  } catch (err) {
    const postFrom = await tryGetAttr(ctx, fromDirId);
    const postTo = await tryGetAttr(ctx, toDirId);
    writer.writeUint32(statusFromError(err));
    writeWccData(writer, preFrom, postFrom);
    writeWccData(writer, preTo, postTo);
    return;
  }
  const postFrom = await tryGetAttr(ctx, fromDirId);
  const postTo = await tryGetAttr(ctx, toDirId);
  if (!ok) {
    writer.writeUint32(NFS3ERR_NOENT);
    writeWccData(writer, preFrom, postFrom);
    writeWccData(writer, preTo, postTo);
    return;
  }
  writer.writeUint32(NFS3_OK);
  writeWccData(writer, preFrom, postFrom);
  writeWccData(writer, preTo, postTo);
}
