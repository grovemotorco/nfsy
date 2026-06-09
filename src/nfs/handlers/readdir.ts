import { statusFromError } from "../../errors.ts";
import type { FileAttributes } from "../../provider/types.ts";
import { writeSuccessReplyHeader } from "../../rpc/types.ts";
import type { XdrReader } from "../../xdr/reader.ts";
import { XdrWriter } from "../../xdr/writer.ts";
import { writePostOpAttr } from "../attrs.ts";
import { NFS3_OK, NFS3ERR_NOTDIR, NFS3ERR_STALE, NFS3ERR_TOOSMALL } from "../types.ts";
import { type NfsContext, ensure8Bytes, readHandleOptional } from "./_shared.ts";

export async function handleReaddir(
  writer: XdrWriter,
  xid: number,
  reader: XdrReader,
  ctx: NfsContext,
): Promise<void> {
  const { id: dirId, status: dirStatus } = readHandleOptional(reader, ctx);
  const cookie = reader.readUint64();
  const cookieVerf = reader.readFixedOpaque(8);
  const count = reader.readUint32();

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
  // Seed fetch with a conservative upper-bound entry count. Per-entry
  // byte budgeting below still drops any that would overflow `count`.
  const maxEntries = Math.max(1, Math.floor(count / 28));
  let result;
  try {
    result = await ctx.provider.readdir(dirId, cookie, cookieVerf, maxEntries);
  } catch (err) {
    writer.writeUint32(statusFromError(err));
    writePostOpAttr(writer, dirAttrs);
    return;
  }
  if (!result) {
    // The handle decoded successfully and getattr returned attributes for it
    // moments ago, so a null readdir means the directory was removed in the
    // gap. RFC 1813 reserves BADHANDLE for handles that fail internal
    // consistency checks; a vanished object is NFS3ERR_STALE.
    writer.writeUint32(NFS3ERR_STALE);
    writePostOpAttr(writer, dirAttrs);
    return;
  }

  // RFC 1813 §3.3.16: `count` is the maximum size of the entire
  // READDIR3resok structure including XDR overhead. resok layout is:
  //   post_op_attr (4 + 84 when present, 4 when absent)
  //   cookieverf3  (8)
  //   entry list   (per entry: value_follows(4) + fileid(8) + name_len(4)
  //                 + padded(name) + cookie(8) = 24 + padded(name))
  //   value_follows(4) terminator + bool eof(4)
  // Reserve the fixed parts up front so we never overrun the cap.
  const postOpAttrSize = dirAttrs ? 4 + 84 : 4;
  const resokFixedOverhead = postOpAttrSize + 8 + 4 + 4;
  if (resokFixedOverhead > count) {
    writer.writeUint32(NFS3ERR_TOOSMALL);
    writePostOpAttr(writer, dirAttrs);
    return;
  }
  let eof = result.eof;
  const entries = new XdrWriter();
  let acceptedEntries = 0;
  for (const e of result.entries) {
    const entry = new XdrWriter();
    entry.writeBool(true);
    entry.writeUint64(e.fileId);
    entry.writeString(e.name);
    entry.writeUint64(e.cookie);
    if (resokFixedOverhead + entries.length + entry.length > count) {
      eof = false;
      break;
    }
    entries.append(entry);
    acceptedEntries++;
  }

  if (acceptedEntries === 0 && (result.entries.length > 0 || !result.eof)) {
    writer.writeUint32(NFS3ERR_TOOSMALL);
    writePostOpAttr(writer, dirAttrs);
    return;
  }

  writer.writeUint32(NFS3_OK);
  writePostOpAttr(writer, dirAttrs);
  writer.writeFixedOpaque(ensure8Bytes(result.cookieVerifier));
  writer.append(entries);
  writer.writeBool(false);
  writer.writeBool(eof);
}
