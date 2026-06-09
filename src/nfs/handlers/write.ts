import { statusFromError } from "../../errors.ts";
import type { FileAttributes, WriteResult, WriteStability } from "../../provider/types.ts";
import { writeSuccessReplyHeader } from "../../rpc/types.ts";
import { XdrError, type XdrReader } from "../../xdr/reader.ts";
import type { XdrWriter } from "../../xdr/writer.ts";
import { writeWccData } from "../attrs.ts";
import {
  NFS3_OK,
  NFS3ERR_INVAL,
  NFS3ERR_ROFS,
  NFS3ERR_STALE,
  NFS_MAX_RW,
  STABLE_DATA_SYNC,
  STABLE_FILE_SYNC,
} from "../types.ts";
import {
  type NfsContext,
  drainWriteCache,
  ensure8Bytes,
  isWritable,
  readHandleOptional,
  tryGetAttr,
  stableHowToInt,
} from "./_shared.ts";

export async function handleWrite(
  writer: XdrWriter,
  xid: number,
  reader: XdrReader,
  ctx: NfsContext,
): Promise<void> {
  const { id, status } = readHandleOptional(reader, ctx);
  const offset = reader.readUint64();
  const declaredCount = reader.readUint32();
  const stableNum = reader.readUint32();
  const data = reader.readVarOpaque();

  if (data.length !== declaredCount) {
    throw new XdrError(`WRITE count ${declaredCount} does not match payload length ${data.length}`);
  }
  // RFC 1813 §3.3.7: data larger than wtmax is still a well-formed WRITE.
  // The server may perform a short write of at most wtmax bytes rather than
  // rejecting the request at XDR decode time.
  const effectiveData = data.length > NFS_MAX_RW ? data.subarray(0, NFS_MAX_RW) : data;

  const stable: WriteStability =
    stableNum === STABLE_FILE_SYNC
      ? "file-sync"
      : stableNum === STABLE_DATA_SYNC
        ? "data-sync"
        : "unstable";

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

  // Primary fact-check: getattr is what tells us the handle still resolves
  // to a live object. tryGetAttr can't distinguish "vanished" from "backend
  // faulted", so use the direct call here and translate failures explicitly.
  let pre: FileAttributes | null;
  try {
    pre = await ctx.provider.getattr(id);
  } catch (err) {
    writer.writeUint32(statusFromError(err));
    writeWccData(writer, null, null);
    return;
  }
  // RFC 1813 §3.3.7: a well-formed handle whose object no longer exists
  // (revoked / removed between decode and write) MUST return NFS3ERR_STALE.
  if (!pre) {
    writer.writeUint32(NFS3ERR_STALE);
    writeWccData(writer, null, null);
    return;
  }
  // RFC 1813 §3.3.7: WRITE against any non-regular file (directory,
  // symlink, special device, fifo, socket) MUST return NFS3ERR_INVAL.
  if (pre.type !== "regular") {
    writer.writeUint32(NFS3ERR_INVAL);
    writeWccData(writer, pre, pre);
    return;
  }

  // Server-owned writeback. UNSTABLE writes ack immediately and queue for
  // flush on COMMIT or on the next stable op. Stable writes drain any
  // outstanding buffered chunks first so the provider observes writes in
  // arrival order.
  if (stable === "unstable") {
    // Enforce the distinct-file cap before accepting a new entry. If this
    // fileId isn't already tracked and the cache is full, force-flush the
    // oldest file through the provider as FILE_SYNC so memory stays bounded
    // under a client that never commits.
    if (ctx.writeCache.peek(id) === null && ctx.writeCache.isOverCapacity()) {
      const victim = ctx.writeCache.oldestFileId();
      if (victim !== null && victim !== id) {
        try {
          const drained = await drainWriteCache(ctx, victim);
          if (!drained) {
            // Victim's handle is gone; its buffered bytes are unrecoverable.
            // Not our new write's problem; proceed with buffering.
          }
        } catch (err) {
          const post = await tryGetAttr(ctx, id);
          writer.writeUint32(statusFromError(err));
          writeWccData(writer, pre, post);
          return;
        }
      }
    }
    ctx.writeCache.buffer(id, offset, data);
    const post = await tryGetAttr(ctx, id);
    writer.writeUint32(NFS3_OK);
    writeWccData(writer, pre, post);
    writer.writeUint32(effectiveData.length);
    writer.writeUint32(stableHowToInt("unstable"));
    writer.writeFixedOpaque(ensure8Bytes(ctx.provider.writeVerifier));
    return;
  }

  try {
    const drained = await drainWriteCache(ctx, id);
    if (!drained) {
      const post = await tryGetAttr(ctx, id);
      writer.writeUint32(NFS3ERR_STALE);
      writeWccData(writer, pre, post);
      return;
    }
  } catch (err) {
    const post = await tryGetAttr(ctx, id);
    writer.writeUint32(statusFromError(err));
    writeWccData(writer, pre, post);
    return;
  }

  let result: WriteResult | null;
  try {
    result = await ctx.provider.write(id, offset, effectiveData, stable);
  } catch (err) {
    const post = await tryGetAttr(ctx, id);
    writer.writeUint32(statusFromError(err));
    writeWccData(writer, pre, post);
    return;
  }
  const post = await tryGetAttr(ctx, id);
  if (!result) {
    writer.writeUint32(NFS3ERR_STALE);
    writeWccData(writer, pre, post);
    return;
  }
  writer.writeUint32(NFS3_OK);
  writeWccData(writer, pre, post);
  writer.writeUint32(result.count);
  writer.writeUint32(stableHowToInt(result.committed));
  writer.writeFixedOpaque(ensure8Bytes(result.verifier));
}
