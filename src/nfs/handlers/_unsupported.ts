import type { XdrReader } from "../../xdr/reader.ts";
import { NF3BLK, NF3CHR, NF3FIFO, NF3SOCK } from "../types.ts";
import { readSetAttr } from "./_shared.ts";

/** Read an opaque nfs_fh3 argument purely for XDR validation. */
export function readOpaqueHandleArg(reader: XdrReader): void {
  reader.readVarOpaque(64);
}

/**
 * Parse LINK3args purely for XDR validation. Unsupported procedures still
 * need to reject malformed/truncated requests at the RPC layer.
 */
export function discardLinkArgs(reader: XdrReader): void {
  readOpaqueHandleArg(reader); // file
  readOpaqueHandleArg(reader); // link.dir
  reader.readString(); // link.name
}

/**
 * Parse MKNOD3args purely for XDR validation. Unsupported procedures still
 * need to reject malformed/truncated requests at the RPC layer.
 */
export function discardMknodArgs(reader: XdrReader): void {
  readOpaqueHandleArg(reader); // where.dir
  reader.readString(); // where.name
  const type = reader.readUint32();
  switch (type) {
    case NF3CHR:
    case NF3BLK:
      readSetAttr(reader);
      reader.readUint32(); // specdata1
      reader.readUint32(); // specdata2
      break;
    case NF3SOCK:
    case NF3FIFO:
      readSetAttr(reader);
      break;
    default:
      break;
  }
}
