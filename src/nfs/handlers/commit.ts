import { statusFromError } from "../../errors.ts";
import type { WriteVerifier } from "../../provider/types.ts";
import { writeSuccessReplyHeader } from "../../rpc/types.ts";
import type { XdrReader } from "../../xdr/reader.ts";
import type { XdrWriter } from "../../xdr/writer.ts";
import { writeWccData } from "../attrs.ts";
import { NFS3_OK, NFS3ERR_INVAL, NFS3ERR_ROFS, NFS3ERR_STALE } from "../types.ts";
import {
  type NfsContext,
  drainWriteCache,
  ensure8Bytes,
  isWritable,
  readHandleOptional,
  tryGetAttr,
} from "./_shared.ts";

export async function handleCommit(
  writer: XdrWriter,
  xid: number,
  reader: XdrReader,
  ctx: NfsContext,
): Promise<void> {
  const { id, status } = readHandleOptional(reader, ctx);
  const offset = reader.readUint64();
  const count = reader.readUint32();

  writeSuccessReplyHeader(writer, xid);
  if (id === null) {
    writer.writeUint32(status);
    writeWccData(writer, null, null);
    return;
  }
  const pre = await tryGetAttr(ctx, id);
  if (!isWritable(ctx)) {
    writer.writeUint32(NFS3ERR_ROFS);
    writeWccData(writer, pre, pre);
    return;
  }

  let resolvedPre = pre;
  try {
    resolvedPre = await ctx.provider.getattr(id);
  } catch (err) {
    writer.writeUint32(statusFromError(err));
    writeWccData(writer, null, null);
    return;
  }
  if (!resolvedPre) {
    writer.writeUint32(NFS3ERR_STALE);
    writeWccData(writer, null, null);
    return;
  }
  // RFC 1813 §3.3.21: COMMIT only applies to regular files.
  if (resolvedPre.type !== "regular") {
    writer.writeUint32(NFS3ERR_INVAL);
    writeWccData(writer, resolvedPre, resolvedPre);
    return;
  }

  // Drain any UNSTABLE writes for this file before the commit point. RFC
  // 1813 §3.3.21 requires COMMIT to make every prior acked write durable;
  // the server-owned cache means those bytes only reach the provider here.
  try {
    const drained = await drainWriteCache(ctx, id);
    if (!drained) {
      const post = await tryGetAttr(ctx, id);
      writer.writeUint32(NFS3ERR_STALE);
      writeWccData(writer, resolvedPre, post);
      return;
    }
  } catch (err) {
    const post = await tryGetAttr(ctx, id);
    writer.writeUint32(statusFromError(err));
    writeWccData(writer, resolvedPre, post);
    return;
  }

  let verifier: WriteVerifier | null;
  try {
    verifier = await ctx.provider.commit(id, offset, count);
  } catch (err) {
    const post = await tryGetAttr(ctx, id);
    writer.writeUint32(statusFromError(err));
    writeWccData(writer, resolvedPre, post);
    return;
  }
  const post = await tryGetAttr(ctx, id);
  // Per the provider contract (see types.ts): null means the handle is
  // unknown. An 8-byte verifier — including ZERO_VERIFIER — is a successful
  // commit ("already stable / no-op" providers return ZERO_VERIFIER).
  if (verifier === null) {
    writer.writeUint32(NFS3ERR_STALE);
    writeWccData(writer, resolvedPre, post);
    return;
  }
  writer.writeUint32(NFS3_OK);
  writeWccData(writer, resolvedPre, post);
  writer.writeFixedOpaque(ensure8Bytes(verifier));
}
