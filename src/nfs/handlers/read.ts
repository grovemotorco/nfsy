import { statusFromError } from "../../errors.ts";
import type { FileAttributes } from "../../provider/types.ts";
import { writeSuccessReplyHeader } from "../../rpc/types.ts";
import type { XdrReader } from "../../xdr/reader.ts";
import type { XdrWriter } from "../../xdr/writer.ts";
import { writePostOpAttr } from "../attrs.ts";
import { NFS3_OK, NFS3ERR_INVAL, NFS3ERR_STALE, NFS_MAX_RW } from "../types.ts";
import { type NfsContext, drainWriteCache, readHandleOptional } from "./_shared.ts";

export async function handleRead(
  writer: XdrWriter,
  xid: number,
  reader: XdrReader,
  ctx: NfsContext,
): Promise<void> {
  const { id, status } = readHandleOptional(reader, ctx);
  const offset = reader.readUint64();
  const requestedCount = reader.readUint32();
  const count = Math.min(requestedCount, NFS_MAX_RW);

  writeSuccessReplyHeader(writer, xid);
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
  // RFC 1813 §3.3.6: any non-regular file (directory, symlink, special
  // device, fifo, socket) MUST return NFS3ERR_INVAL. The spec calls out
  // NFS3ERR_ISDIR as an NFSv2 mistake to avoid here.
  if (attrs.type !== "regular") {
    writer.writeUint32(NFS3ERR_INVAL);
    writePostOpAttr(writer, attrs);
    return;
  }

  // Drain any buffered UNSTABLE writes so the client reads its own bytes
  // back. Without this a write-then-read on the same handle would miss
  // acked-but-not-persisted data.
  try {
    const drained = await drainWriteCache(ctx, id);
    if (!drained) {
      writer.writeUint32(NFS3ERR_STALE);
      writePostOpAttr(writer, attrs);
      return;
    }
  } catch (err) {
    writer.writeUint32(statusFromError(err));
    writePostOpAttr(writer, attrs);
    return;
  }

  let result: { data: Uint8Array; eof: boolean } | null;
  try {
    result = await ctx.provider.read(id, offset, count);
  } catch (err) {
    writer.writeUint32(statusFromError(err));
    writePostOpAttr(writer, attrs);
    return;
  }
  if (!result) {
    writer.writeUint32(NFS3ERR_STALE);
    writePostOpAttr(writer, attrs);
    return;
  }
  writer.writeUint32(NFS3_OK);
  writePostOpAttr(writer, attrs);
  writer.writeUint32(result.data.length);
  writer.writeBool(result.eof);
  writer.writeVarOpaque(result.data);
}
