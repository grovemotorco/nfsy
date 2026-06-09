import { statusFromError } from "../../errors.ts";
import type { FileAttributes } from "../../provider/types.ts";
import { writeSuccessReplyHeader } from "../../rpc/types.ts";
import type { XdrReader } from "../../xdr/reader.ts";
import type { XdrWriter } from "../../xdr/writer.ts";
import { writeFattr3 } from "../attrs.ts";
import { NFS3_OK, NFS3ERR_STALE } from "../types.ts";
import { type NfsContext, readHandleOptional } from "./_shared.ts";

export async function handleGetattr(
  writer: XdrWriter,
  xid: number,
  reader: XdrReader,
  ctx: NfsContext,
): Promise<void> {
  const { id, status } = readHandleOptional(reader, ctx);
  writeSuccessReplyHeader(writer, xid);
  if (id === null) {
    writer.writeUint32(status);
    return;
  }
  let attrs: FileAttributes | null;
  try {
    attrs = await ctx.provider.getattr(id);
  } catch (err) {
    // GETATTR3resfail is void, so the whole fail reply is just the status.
    writer.writeUint32(statusFromError(err));
    return;
  }
  if (!attrs) {
    writer.writeUint32(NFS3ERR_STALE);
    return;
  }
  writer.writeUint32(NFS3_OK);
  writeFattr3(writer, attrs);
}
