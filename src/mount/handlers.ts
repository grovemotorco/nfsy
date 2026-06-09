/**
 * MOUNT v3 handlers — RFC 1813 Appendix I
 */

import {
  AUTH_SYS,
  writeProcUnavailReply,
  writeProgMismatchReply,
  writeSuccessReplyHeader,
} from "../rpc/types.ts";
import type { FileSystemProvider } from "../provider/types.ts";
import { XdrReader } from "../xdr/reader.ts";
import { XdrWriter } from "../xdr/writer.ts";
import type { FileHandleCodec } from "../file-handle.ts";
import {
  MNT3_OK,
  MNT3ERR_NOENT,
  MOUNT_VERSION,
  MOUNTPROC3_DUMP,
  MOUNTPROC3_EXPORT,
  MOUNTPROC3_MNT,
  MOUNTPROC3_NULL,
  MOUNTPROC3_UMNT,
  MOUNTPROC3_UMNTALL,
} from "./types.ts";

export interface MountContext {
  provider: FileSystemProvider;
  exportName: string;
  fileHandle: FileHandleCodec;
}

export async function handleMount(
  xid: number,
  procedure: number,
  version: number,
  reader: XdrReader,
  context: MountContext,
): Promise<Uint8Array> {
  const writer = new XdrWriter();

  if (version !== MOUNT_VERSION) {
    writeProgMismatchReply(writer, xid, MOUNT_VERSION, MOUNT_VERSION);
    return writer.toBytes();
  }

  switch (procedure) {
    case MOUNTPROC3_NULL:
      writeSuccessReplyHeader(writer, xid);
      break;
    case MOUNTPROC3_MNT:
      await handleMnt(writer, xid, reader, context);
      break;
    case MOUNTPROC3_UMNT:
      handleUmnt(writer, xid, reader);
      break;
    case MOUNTPROC3_UMNTALL:
      writeSuccessReplyHeader(writer, xid);
      break;
    case MOUNTPROC3_DUMP:
      handleDump(writer, xid);
      break;
    case MOUNTPROC3_EXPORT:
      handleExport(writer, xid, context);
      break;
    default:
      writeProcUnavailReply(writer, xid);
  }

  return writer.toBytes();
}

async function handleMnt(
  writer: XdrWriter,
  xid: number,
  reader: XdrReader,
  context: MountContext,
): Promise<void> {
  const path = reader.readString(1024);
  // RFC: response is just status; on OK, fhandle3 + auth flavor list.
  writeSuccessReplyHeader(writer, xid);

  // Path must match the export. We accept both the export name itself and
  // the simple root path ("/" or "").
  const isRoot =
    path === context.exportName || path === "/" || path === "" || path === context.exportName + "/";
  if (!isRoot) {
    writer.writeUint32(MNT3ERR_NOENT);
    return;
  }

  const rootId = context.provider.rootId();
  const fh = context.fileHandle.encode(rootId);
  writer.writeUint32(MNT3_OK);
  writer.writeVarOpaque(fh);
  // AUTH_NONE is deliberately not offered for data-plane traffic; see the
  // auth policy in NfsServer#dispatch.
  writer.writeUint32Array([AUTH_SYS]);
}

function handleUmnt(writer: XdrWriter, xid: number, reader: XdrReader): void {
  // Read and discard the path; we keep no per-mount state.
  reader.readString(1024);
  writeSuccessReplyHeader(writer, xid);
}

function handleDump(writer: XdrWriter, xid: number): void {
  // mountlist3 is a linked list of active client mounts. We keep no
  // per-mount registry (umnt/umntall are no-ops), so the list is always
  // empty: one bool=false terminates the chain.
  writeSuccessReplyHeader(writer, xid);
  writer.writeBool(false);
}

function handleExport(writer: XdrWriter, xid: number, context: MountContext): void {
  writeSuccessReplyHeader(writer, xid);
  // exportnode3 is a linked list. Single export.
  writer.writeBool(true);
  writer.writeString(context.exportName);
  writer.writeBool(false); // no group restrictions
  writer.writeBool(false); // end of export list
}
