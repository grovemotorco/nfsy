import { statusFromError } from "../../errors.ts";
import type { FileAttributes } from "../../provider/types.ts";
import { writeSuccessReplyHeader } from "../../rpc/types.ts";
import type { XdrReader } from "../../xdr/reader.ts";
import { XdrWriter } from "../../xdr/writer.ts";
import { writePostOpAttr, writePostOpFh } from "../attrs.ts";
import { NFS3_OK, NFS3ERR_NOTDIR, NFS3ERR_STALE, NFS3ERR_TOOSMALL } from "../types.ts";
import { type NfsContext, ensure8Bytes, readHandleOptional, tryGetAttr } from "./_shared.ts";

export async function handleReaddirplus(
  writer: XdrWriter,
  xid: number,
  reader: XdrReader,
  ctx: NfsContext,
): Promise<void> {
  const { id: dirId, status: dirStatus } = readHandleOptional(reader, ctx);
  const cookie = reader.readUint64();
  const cookieVerf = reader.readFixedOpaque(8);
  const dircount = reader.readUint32();
  const maxcount = reader.readUint32();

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
  // Per RFC 1813 READDIRPLUS has two independent size caps: `dircount`
  // bounds the name+cookie "directory information" bytes (what a plain
  // READDIR reply would cost), while `maxcount` bounds the full reply
  // including post_op_attr and post_op_fh3 per entry. Both are honoured.
  //
  // Per-entry plus-payload, conservatively:
  //   list marker (4) + fileid (8) + name_len (4) + padded(name) +
  //   cookie (8) + post_op_attr_present (4) + fattr3 (84) +
  //   post_op_fh3_present (4) + fh_len (4) + padded(fh=16) = 136 + padded(name)
  // Per-entry dircount portion: fileid (8) + name_len (4) + padded(name) +
  //   cookie (8) + list marker (4) = 24 + padded(name)
  const maxEntries = Math.max(1, Math.floor(maxcount / 200));
  let result;
  try {
    result = await ctx.provider.readdir(dirId, cookie, cookieVerf, maxEntries);
  } catch (err) {
    writer.writeUint32(statusFromError(err));
    writePostOpAttr(writer, dirAttrs);
    return;
  }
  if (!result) {
    // See readdir.ts: handle was already validated and getattr succeeded,
    // so a null result indicates the directory was removed in the gap.
    // BADHANDLE is reserved for handle-consistency failures; this is STALE.
    writer.writeUint32(NFS3ERR_STALE);
    writePostOpAttr(writer, dirAttrs);
    return;
  }
  // RFC 1813 §3.3.17: `maxcount` bounds the size of the READDIRPLUS3resok
  // structure only — NOT the RPC envelope and NOT the nfsstat3 discriminant
  // of READDIRPLUS3res. resok layout is:
  //   post_op_attr (4 + 84 when present, 4 when absent)
  //   cookieverf3  (8)
  //   entry list   (variable; per-entry size computed below)
  //   value_follows(4) terminator + bool eof(4)
  const postOpAttrSize = dirAttrs ? 4 + 84 : 4;
  const resokFixedOverhead = postOpAttrSize + 8 + 4 + 4;
  let dirBytes = 0;
  if (resokFixedOverhead > maxcount) {
    writer.writeUint32(NFS3ERR_TOOSMALL);
    writePostOpAttr(writer, dirAttrs);
    return;
  }
  let eof = result.eof;
  const encoder = new TextEncoder();
  const entries = new XdrWriter();
  let acceptedEntries = 0;
  for (const e of result.entries) {
    const entryAttrs = e.attrs ?? (await tryGetAttr(ctx, e.fileId));
    const entry = new XdrWriter();
    entry.writeBool(true);
    entry.writeUint64(e.fileId);
    entry.writeString(e.name);
    entry.writeUint64(e.cookie);
    writePostOpAttr(entry, entryAttrs);
    writePostOpFh(entry, ctx.fileHandle.encode(e.fileId));

    const paddedName = Math.ceil(encoder.encode(e.name).length / 4) * 4;
    const entryDirBytes = 24 + paddedName;
    if (
      resokFixedOverhead + entries.length + entry.length > maxcount ||
      (dircount > 0 && dirBytes + entryDirBytes > dircount)
    ) {
      eof = false;
      break;
    }
    entries.append(entry);
    dirBytes += entryDirBytes;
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
