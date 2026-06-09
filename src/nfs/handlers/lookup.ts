import { statusFromError } from "../../errors.ts";
import type { FileAttributes, FileId } from "../../provider/types.ts";
import { writeSuccessReplyHeader } from "../../rpc/types.ts";
import type { XdrReader } from "../../xdr/reader.ts";
import type { XdrWriter } from "../../xdr/writer.ts";
import { writePostOpAttr } from "../attrs.ts";
import { NFS3_OK, NFS3ERR_NOENT, NFS3ERR_NOTDIR, NFS3ERR_STALE } from "../types.ts";
import {
  type NfsContext,
  readFilename,
  readHandleOptional,
  rethrowIfDecodeError,
  tryGetAttr,
} from "./_shared.ts";

export async function handleLookup(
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
    writePostOpAttr(writer, null);
    return;
  }

  writeSuccessReplyHeader(writer, xid);
  if (dirId === null) {
    writer.writeUint32(dirStatus);
    writePostOpAttr(writer, null);
    return;
  }

  let dirAttrs: FileAttributes | null;
  try {
    dirAttrs = await ctx.provider.getattr(dirId);
  } catch (err) {
    writer.writeUint32(statusFromError(err));
    writePostOpAttr(writer, null);
    return;
  }
  if (!dirAttrs) {
    writer.writeUint32(NFS3ERR_STALE);
    writePostOpAttr(writer, null);
    return;
  }
  if (dirAttrs.type !== "directory") {
    writer.writeUint32(NFS3ERR_NOTDIR);
    writePostOpAttr(writer, dirAttrs);
    return;
  }

  let resolvedId: FileId | null = null;
  if (name === ".") resolvedId = dirId;
  else {
    try {
      resolvedId = await ctx.provider.lookup(dirId, name);
    } catch (err) {
      writer.writeUint32(statusFromError(err));
      writePostOpAttr(writer, dirAttrs);
      return;
    }
  }

  if (resolvedId === null) {
    writer.writeUint32(NFS3ERR_NOENT);
    writePostOpAttr(writer, dirAttrs);
    return;
  }

  const fileAttrs = await tryGetAttr(ctx, resolvedId);
  writer.writeUint32(NFS3_OK);
  writer.writeVarOpaque(ctx.fileHandle.encode(resolvedId));
  writePostOpAttr(writer, fileAttrs);
  writePostOpAttr(writer, dirAttrs);
}
