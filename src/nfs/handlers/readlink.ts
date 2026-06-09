import { statusFromError } from "../../errors.ts";
import type { FileAttributes } from "../../provider/types.ts";
import { writeSuccessReplyHeader } from "../../rpc/types.ts";
import type { XdrReader } from "../../xdr/reader.ts";
import type { XdrWriter } from "../../xdr/writer.ts";
import { writePostOpAttr } from "../attrs.ts";
import { NFS3_OK, NFS3ERR_INVAL, NFS3ERR_NOTSUPP, NFS3ERR_STALE } from "../types.ts";
import { type NfsContext, readHandleOptional } from "./_shared.ts";

export async function handleReadlink(
  writer: XdrWriter,
  xid: number,
  reader: XdrReader,
  ctx: NfsContext,
): Promise<void> {
  const { id, status } = readHandleOptional(reader, ctx);
  writeSuccessReplyHeader(writer, xid);
  // Providers opt out of symlinks by setting features.symlinks = false; a
  // stray READLINK under that configuration must be NOTSUPP, not STALE.
  if (ctx.provider.features?.symlinks === false) {
    writer.writeUint32(NFS3ERR_NOTSUPP);
    writePostOpAttr(writer, null);
    return;
  }
  if (id === null) {
    writer.writeUint32(status);
    writePostOpAttr(writer, null);
    return;
  }
  let attrs: FileAttributes | null;
  try {
    attrs = await ctx.provider.getattr(id);
  } catch (err) {
    writer.writeUint32(statusFromError(err));
    writePostOpAttr(writer, null);
    return;
  }
  if (!attrs) {
    writer.writeUint32(NFS3ERR_STALE);
    writePostOpAttr(writer, null);
    return;
  }
  if (attrs.type !== "symlink") {
    writer.writeUint32(NFS3ERR_INVAL);
    writePostOpAttr(writer, attrs);
    return;
  }
  let target: string | null;
  try {
    target = await ctx.provider.readlink(id);
  } catch (err) {
    writer.writeUint32(statusFromError(err));
    writePostOpAttr(writer, attrs);
    return;
  }
  if (target === null) {
    writer.writeUint32(NFS3ERR_STALE);
    writePostOpAttr(writer, attrs);
    return;
  }
  writer.writeUint32(NFS3_OK);
  writePostOpAttr(writer, attrs);
  writer.writeString(target);
}
