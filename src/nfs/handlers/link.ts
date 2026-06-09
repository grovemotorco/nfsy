import { writeSuccessReplyHeader } from "../../rpc/types.ts";
import type { XdrReader } from "../../xdr/reader.ts";
import type { XdrWriter } from "../../xdr/writer.ts";
import { writePostOpAttr, writeWccData } from "../attrs.ts";
import { NFS3ERR_NOTSUPP } from "../types.ts";
import { discardLinkArgs } from "./_unsupported.ts";

export async function handleLink(writer: XdrWriter, xid: number, reader: XdrReader): Promise<void> {
  // Parse the full LINK3args so malformed/truncated requests still surface as
  // RPC GARBAGE_ARGS before we return the intentional NOTSUPP status.
  discardLinkArgs(reader);

  // LINK is permanently NOTSUPP — this server does not model hardlinks.
  writeSuccessReplyHeader(writer, xid);
  writer.writeUint32(NFS3ERR_NOTSUPP);
  writePostOpAttr(writer, null); // file_attributes
  writeWccData(writer, null, null); // link_dir_wcc
}
