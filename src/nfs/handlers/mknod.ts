import { writeSuccessReplyHeader } from "../../rpc/types.ts";
import type { XdrReader } from "../../xdr/reader.ts";
import type { XdrWriter } from "../../xdr/writer.ts";
import { writeWccData } from "../attrs.ts";
import { NFS3ERR_NOTSUPP } from "../types.ts";
import { discardMknodArgs } from "./_unsupported.ts";

export async function handleMknod(
  writer: XdrWriter,
  xid: number,
  reader: XdrReader,
): Promise<void> {
  // Decode the full MKNOD3args payload first so malformed/truncated calls
  // still surface as RPC GARBAGE_ARGS instead of being treated as a valid
  // NOTSUPP reply.
  discardMknodArgs(reader);

  // MKNOD3resfail has only wcc_data dir_wcc. We never need device files.
  writeSuccessReplyHeader(writer, xid);
  writer.writeUint32(NFS3ERR_NOTSUPP);
  writeWccData(writer, null, null);
}
