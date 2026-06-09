import { statusFromError } from "../../errors.ts";
import type { FileAttributes } from "../../provider/types.ts";
import { writeSuccessReplyHeader } from "../../rpc/types.ts";
import type { XdrReader } from "../../xdr/reader.ts";
import type { XdrWriter } from "../../xdr/writer.ts";
import { writePostOpAttr } from "../attrs.ts";
import {
  ACCESS3_DELETE,
  ACCESS3_EXECUTE,
  ACCESS3_EXTEND,
  ACCESS3_LOOKUP,
  ACCESS3_MODIFY,
  ACCESS3_READ,
  NFS3_OK,
  NFS3ERR_STALE,
} from "../types.ts";
import { type NfsContext, isWritable, readHandleOptional } from "./_shared.ts";

export async function handleAccess(
  writer: XdrWriter,
  xid: number,
  reader: XdrReader,
  ctx: NfsContext,
): Promise<void> {
  const { id, status } = readHandleOptional(reader, ctx);
  const requested = reader.readUint32();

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

  // RFC 1813 §3.3.4 binds each ACCESS3_ bit to the kinds of objects it has
  // meaning for. Mask the irrelevant bits off up front so the response
  // never claims a permission that the type makes nonsensical:
  //   LOOKUP  — directories only
  //   DELETE  — directories only (entry removal)
  //   EXECUTE — non-directories only
  // READ/MODIFY/EXTEND apply to both directories (read/modify/add entries)
  // and non-directories (read/rewrite/extend file data), so we let those
  // through unchanged.
  const isDir = attrs.type === "directory";
  const typeMask = isDir ? ~ACCESS3_EXECUTE : ~(ACCESS3_LOOKUP | ACCESS3_DELETE);
  const meaningful = requested & typeMask;
  let granted = meaningful & (ACCESS3_READ | ACCESS3_LOOKUP | ACCESS3_EXECUTE);
  if (isWritable(ctx)) {
    granted |= meaningful & (ACCESS3_MODIFY | ACCESS3_EXTEND | ACCESS3_DELETE);
  }

  writer.writeUint32(NFS3_OK);
  writePostOpAttr(writer, attrs);
  writer.writeUint32(granted);
}
