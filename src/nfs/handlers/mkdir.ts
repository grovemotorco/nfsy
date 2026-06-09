import { statusFromError } from "../../errors.ts";
import type { FileAttributes, FileId } from "../../provider/types.ts";
import { writeSuccessReplyHeader } from "../../rpc/types.ts";
import type { XdrReader } from "../../xdr/reader.ts";
import type { XdrWriter } from "../../xdr/writer.ts";
import { writePostOpAttr, writePostOpFh, writeWccData } from "../attrs.ts";
import { NFS3_OK, NFS3ERR_NOTDIR, NFS3ERR_ROFS, NFS3ERR_STALE } from "../types.ts";
import {
  type NfsContext,
  isWritable,
  readFilename,
  readHandleOptional,
  readSetAttr,
  rethrowIfDecodeError,
  tryGetAttr,
} from "./_shared.ts";

export async function handleMkdir(
  writer: XdrWriter,
  xid: number,
  reader: XdrReader,
  ctx: NfsContext,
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
  const attrs = readSetAttr(reader);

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

  let result: { id: FileId; attrs: FileAttributes } | null;
  try {
    result = await ctx.provider.mkdir(dirId, name, attrs);
  } catch (err) {
    const postDir = await tryGetAttr(ctx, dirId);
    writer.writeUint32(statusFromError(err));
    writeWccData(writer, preDir, postDir);
    return;
  }
  const postDir = await tryGetAttr(ctx, dirId);
  if (!result) {
    writer.writeUint32(NFS3ERR_STALE);
    writeWccData(writer, preDir, postDir);
    return;
  }
  writer.writeUint32(NFS3_OK);
  writePostOpFh(writer, ctx.fileHandle.encode(result.id));
  writePostOpAttr(writer, result.attrs);
  writeWccData(writer, preDir, postDir);
}
