/**
 * NFS v3 procedure dispatcher — RFC 1813.
 *
 * Each handler lives in its own file under this directory and follows the
 * same shape:
 *   1. Read its arguments from the XDR reader
 *   2. Call into the FileSystemProvider
 *   3. Write the reply via the XDR writer
 *
 * Errors thrown as NfsError become the corresponding NFS3ERR status with
 * the procedure-appropriate WCC payload. Other thrown errors become
 * NFS3ERR_SERVERFAULT.
 */

import { statusFromError } from "../../errors.ts";
import {
  writeProcUnavailReply,
  writeProgMismatchReply,
  writeSuccessReplyHeader,
} from "../../rpc/types.ts";
import { XdrError, type XdrReader } from "../../xdr/reader.ts";
import { XdrWriter } from "../../xdr/writer.ts";
import {
  NFS_VERSION,
  NFSPROC3_ACCESS,
  NFSPROC3_COMMIT,
  NFSPROC3_CREATE,
  NFSPROC3_FSINFO,
  NFSPROC3_FSSTAT,
  NFSPROC3_GETATTR,
  NFSPROC3_LINK,
  NFSPROC3_LOOKUP,
  NFSPROC3_MKDIR,
  NFSPROC3_MKNOD,
  NFSPROC3_NULL,
  NFSPROC3_PATHCONF,
  NFSPROC3_READ,
  NFSPROC3_READDIR,
  NFSPROC3_READDIRPLUS,
  NFSPROC3_READLINK,
  NFSPROC3_REMOVE,
  NFSPROC3_RENAME,
  NFSPROC3_RMDIR,
  NFSPROC3_SETATTR,
  NFSPROC3_SYMLINK,
  NFSPROC3_WRITE,
} from "../types.ts";
import { handleAccess } from "./access.ts";
import { handleCommit } from "./commit.ts";
import { handleCreate } from "./create.ts";
import { handleFsinfo, handleFsstat, handlePathconf } from "./fsinfo.ts";
import { handleGetattr } from "./getattr.ts";
import { handleLink } from "./link.ts";
import { handleLookup } from "./lookup.ts";
import { handleMkdir } from "./mkdir.ts";
import { handleMknod } from "./mknod.ts";
import { handleRead } from "./read.ts";
import { handleReaddir } from "./readdir.ts";
import { handleReaddirplus } from "./readdirplus.ts";
import { handleReadlink } from "./readlink.ts";
import { handleRemove, handleRmdir } from "./remove.ts";
import { handleRename } from "./rename.ts";
import { handleSetattr } from "./setattr.ts";
import { handleSymlink } from "./symlink.ts";
import { handleWrite } from "./write.ts";
import type { NfsContext } from "./_shared.ts";

export type { NfsContext } from "./_shared.ts";

export async function handleNfs(
  xid: number,
  procedure: number,
  version: number,
  reader: XdrReader,
  context: NfsContext,
): Promise<Uint8Array> {
  const writer = new XdrWriter();

  if (version !== NFS_VERSION) {
    writeProgMismatchReply(writer, xid, NFS_VERSION, NFS_VERSION);
    return writer.toBytes();
  }

  try {
    switch (procedure) {
      case NFSPROC3_NULL:
        writeSuccessReplyHeader(writer, xid);
        break;
      case NFSPROC3_GETATTR:
        await handleGetattr(writer, xid, reader, context);
        break;
      case NFSPROC3_SETATTR:
        await handleSetattr(writer, xid, reader, context);
        break;
      case NFSPROC3_LOOKUP:
        await handleLookup(writer, xid, reader, context);
        break;
      case NFSPROC3_ACCESS:
        await handleAccess(writer, xid, reader, context);
        break;
      case NFSPROC3_READLINK:
        await handleReadlink(writer, xid, reader, context);
        break;
      case NFSPROC3_READ:
        await handleRead(writer, xid, reader, context);
        break;
      case NFSPROC3_WRITE:
        await handleWrite(writer, xid, reader, context);
        break;
      case NFSPROC3_CREATE:
        await handleCreate(writer, xid, reader, context);
        break;
      case NFSPROC3_MKDIR:
        await handleMkdir(writer, xid, reader, context);
        break;
      case NFSPROC3_SYMLINK:
        await handleSymlink(writer, xid, reader, context);
        break;
      case NFSPROC3_MKNOD:
        await handleMknod(writer, xid, reader);
        break;
      case NFSPROC3_REMOVE:
        await handleRemove(writer, xid, reader, context);
        break;
      case NFSPROC3_RMDIR:
        await handleRmdir(writer, xid, reader, context);
        break;
      case NFSPROC3_RENAME:
        await handleRename(writer, xid, reader, context);
        break;
      case NFSPROC3_LINK:
        await handleLink(writer, xid, reader);
        break;
      case NFSPROC3_READDIR:
        await handleReaddir(writer, xid, reader, context);
        break;
      case NFSPROC3_READDIRPLUS:
        await handleReaddirplus(writer, xid, reader, context);
        break;
      case NFSPROC3_FSSTAT:
        await handleFsstat(writer, xid, reader, context);
        break;
      case NFSPROC3_FSINFO:
        await handleFsinfo(writer, xid, reader, context);
        break;
      case NFSPROC3_PATHCONF:
        await handlePathconf(writer, xid, reader, context);
        break;
      case NFSPROC3_COMMIT:
        await handleCommit(writer, xid, reader, context);
        break;
      default:
        writeProcUnavailReply(writer, xid);
    }
  } catch (err) {
    if (err instanceof XdrError) throw err;
    // Reset writer (we may have partially written) and return SERVERFAULT-style.
    const errWriter = new XdrWriter();
    writeSuccessReplyHeader(errWriter, xid);
    errWriter.writeUint32(statusFromError(err));
    return errWriter.toBytes();
  }

  return writer.toBytes();
}
