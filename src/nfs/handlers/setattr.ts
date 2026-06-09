import { statusFromError } from "../../errors.ts";
import type { FileAttributes, NfsTime, SetAttr } from "../../provider/types.ts";
import { writeSuccessReplyHeader } from "../../rpc/types.ts";
import type { XdrReader } from "../../xdr/reader.ts";
import type { XdrWriter } from "../../xdr/writer.ts";
import { writeWccData } from "../attrs.ts";
import { NFS3_OK, NFS3ERR_ROFS, NFS3ERR_STALE } from "../types.ts";
import {
  type NfsContext,
  drainWriteCache,
  isWritable,
  readHandleOptional,
  readSattrGuard,
  readSetAttr,
  rethrowIfDecodeError,
  tryGetAttr,
} from "./_shared.ts";

export async function handleSetattr(
  writer: XdrWriter,
  xid: number,
  reader: XdrReader,
  ctx: NfsContext,
): Promise<void> {
  const { id, status } = readHandleOptional(reader, ctx);
  let setAttrs: SetAttr | null = null;
  let guard: NfsTime | undefined;
  try {
    setAttrs = readSetAttr(reader);
    guard = readSattrGuard(reader);
  } catch (err) {
    rethrowIfDecodeError(err);
    writeSuccessReplyHeader(writer, xid);
    writer.writeUint32(NFS3ERR_STALE);
    writeWccData(writer, null, null);
    return;
  }

  writeSuccessReplyHeader(writer, xid);
  if (id === null) {
    writer.writeUint32(status);
    writeWccData(writer, null, null);
    return;
  }
  if (!isWritable(ctx)) {
    const pre = await tryGetAttr(ctx, id);
    writer.writeUint32(NFS3ERR_ROFS);
    writeWccData(writer, pre, pre);
    return;
  }

  const pre = await tryGetAttr(ctx, id);

  // Truncating via size= MUST happen after any pending UNSTABLE writes are
  // flushed; otherwise a post-truncate drain would re-grow the file past
  // the requested size. Non-size SETATTRs don't interact with buffered
  // bytes — skip the drain in that case to avoid unnecessary provider
  // traffic on chmod/chown/utimes.
  if (setAttrs!.size !== undefined) {
    try {
      const drained = await drainWriteCache(ctx, id);
      if (!drained) {
        writer.writeUint32(NFS3ERR_STALE);
        writeWccData(writer, pre, pre);
        return;
      }
    } catch (err) {
      writer.writeUint32(statusFromError(err));
      writeWccData(writer, pre, pre);
      return;
    }
  }

  let post: FileAttributes | null;
  try {
    post = await ctx.provider.setattr(id, setAttrs!, guard);
  } catch (err) {
    writer.writeUint32(statusFromError(err));
    writeWccData(writer, pre, pre);
    return;
  }
  if (!post) {
    writer.writeUint32(NFS3ERR_STALE);
    writeWccData(writer, pre, pre);
    return;
  }
  writer.writeUint32(NFS3_OK);
  writeWccData(writer, pre, post);
}
