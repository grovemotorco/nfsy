/**
 * FSSTAT / FSINFO / PATHCONF — all thin per-filesystem info procedures.
 */

import { statusFromError } from "../../errors.ts";
import type { FileAttributes } from "../../provider/types.ts";
import { writeSuccessReplyHeader } from "../../rpc/types.ts";
import type { XdrReader } from "../../xdr/reader.ts";
import type { XdrWriter } from "../../xdr/writer.ts";
import { writeNfsTime, writePostOpAttr } from "../attrs.ts";
import {
  FSF3_CANSETTIME,
  FSF3_HOMOGENEOUS,
  FSF3_LINK,
  FSF3_SYMLINK,
  NAME_MAX,
  NFS3_OK,
  NFS3ERR_STALE,
  NFS_MAX_FILESIZE,
  NFS_MAX_RW,
} from "../types.ts";
import { type NfsContext, readHandleOptional } from "./_shared.ts";

async function readHandleAttrs(
  writer: XdrWriter,
  xid: number,
  reader: XdrReader,
  ctx: NfsContext,
): Promise<FileAttributes | "written"> {
  const { id, status } = readHandleOptional(reader, ctx);
  writeSuccessReplyHeader(writer, xid);
  if (id === null) {
    writer.writeUint32(status);
    writePostOpAttr(writer, null);
    return "written";
  }
  let attrs: FileAttributes | null;
  try {
    attrs = await ctx.provider.getattr(id);
  } catch (err) {
    writer.writeUint32(statusFromError(err));
    writePostOpAttr(writer, null);
    return "written";
  }
  if (!attrs) {
    writer.writeUint32(NFS3ERR_STALE);
    writePostOpAttr(writer, null);
    return "written";
  }
  return attrs;
}

export async function handleFsstat(
  writer: XdrWriter,
  xid: number,
  reader: XdrReader,
  ctx: NfsContext,
): Promise<void> {
  const attrs = await readHandleAttrs(writer, xid, reader, ctx);
  if (attrs === "written") return;
  writer.writeUint32(NFS3_OK);
  writePostOpAttr(writer, attrs);
  // Conservative large values; the loopback FS is virtual.
  const TB = 1024n * 1024n * 1024n * 1024n;
  const FILES = 1024n * 1024n * 1024n;
  writer.writeUint64(TB);
  writer.writeUint64(TB);
  writer.writeUint64(TB);
  writer.writeUint64(FILES);
  writer.writeUint64(FILES);
  writer.writeUint64(FILES);
  writer.writeUint32(0); // invarsec
}

export async function handleFsinfo(
  writer: XdrWriter,
  xid: number,
  reader: XdrReader,
  ctx: NfsContext,
): Promise<void> {
  const attrs = await readHandleAttrs(writer, xid, reader, ctx);
  if (attrs === "written") return;
  writer.writeUint32(NFS3_OK);
  writePostOpAttr(writer, attrs);
  writer.writeUint32(NFS_MAX_RW); // rtmax
  writer.writeUint32(NFS_MAX_RW); // rtpref
  writer.writeUint32(4096); // rtmult
  writer.writeUint32(NFS_MAX_RW); // wtmax
  writer.writeUint32(NFS_MAX_RW); // wtpref
  writer.writeUint32(4096); // wtmult
  writer.writeUint32(NFS_MAX_RW); // dtpref
  writer.writeUint64(NFS_MAX_FILESIZE);
  writeNfsTime(writer, { seconds: 0, nseconds: 1_000_000 }); // 1ms time delta
  const features = ctx.provider.features ?? {};
  // Defaults match the handler layer's actual capabilities; see FsFeatures
  // in provider/types.ts for the rationale behind each default.
  let properties = 0;
  if (features.symlinks ?? true) properties |= FSF3_SYMLINK;
  if (features.hardlinks ?? false) properties |= FSF3_LINK;
  if (features.homogeneous ?? true) properties |= FSF3_HOMOGENEOUS;
  if (features.canSetTime ?? true) properties |= FSF3_CANSETTIME;
  writer.writeUint32(properties);
}

export async function handlePathconf(
  writer: XdrWriter,
  xid: number,
  reader: XdrReader,
  ctx: NfsContext,
): Promise<void> {
  const attrs = await readHandleAttrs(writer, xid, reader, ctx);
  if (attrs === "written") return;
  writer.writeUint32(NFS3_OK);
  writePostOpAttr(writer, attrs);
  writer.writeUint32(0); // linkmax (0 = no limit)
  writer.writeUint32(NAME_MAX);
  writer.writeBool(true); // no_trunc
  writer.writeBool(false); // chown_restricted
  writer.writeBool(false); // case_insensitive
  writer.writeBool(true); // case_preserving
}
