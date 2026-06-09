/**
 * NFSv3 attribute and WCC encoders.
 *
 * fattr3 — full attributes, 84 bytes (60 bytes header + 24 bytes timestamps).
 * wcc_attr — pre-op subset (size + mtime + ctime).
 * wcc_data — { pre_op_attr?, post_op_attr? }
 * post_op_attr — bool + optional fattr3
 * post_op_fh3 — bool + optional file handle
 */

import type { FileAttributes, NodeType } from "../provider/types.ts";
import { XdrWriter } from "../xdr/writer.ts";
import { NF3DIR, NF3LNK, NF3REG } from "./types.ts";

export function nodeTypeToFtype3(t: NodeType): number {
  switch (t) {
    case "regular":
      return NF3REG;
    case "directory":
      return NF3DIR;
    case "symlink":
      return NF3LNK;
  }
}

/** fattr3 — full attributes (84 bytes on the wire). */
export function writeFattr3(writer: XdrWriter, attrs: FileAttributes): void {
  writer.writeUint32(nodeTypeToFtype3(attrs.type));
  writer.writeUint32(attrs.mode);
  writer.writeUint32(attrs.nlink);
  writer.writeUint32(attrs.uid);
  writer.writeUint32(attrs.gid);
  writer.writeUint64(attrs.size);
  writer.writeUint64(attrs.used);
  // specdata3 (rdev) — only meaningful for block/char devices
  writer.writeUint32(0);
  writer.writeUint32(0);
  writer.writeUint64(attrs.fsid);
  writer.writeUint64(attrs.fileId);
  writeNfsTime(writer, attrs.atime);
  writeNfsTime(writer, attrs.mtime);
  writeNfsTime(writer, attrs.ctime);
}

export function writeNfsTime(writer: XdrWriter, t: { seconds: number; nseconds: number }): void {
  writer.writeUint32(t.seconds);
  writer.writeUint32(t.nseconds);
}

/** post_op_attr — `bool attributes_follow; fattr3 attributes` */
export function writePostOpAttr(writer: XdrWriter, attrs: FileAttributes | null): void {
  if (attrs) {
    writer.writeBool(true);
    writeFattr3(writer, attrs);
  } else {
    writer.writeBool(false);
  }
}

/** wcc_attr — { size, mtime, ctime } */
export function writeWccAttr(writer: XdrWriter, attrs: FileAttributes): void {
  writer.writeUint64(attrs.size);
  writeNfsTime(writer, attrs.mtime);
  writeNfsTime(writer, attrs.ctime);
}

/** pre_op_attr — `bool attributes_follow; wcc_attr attributes` */
export function writePreOpAttr(writer: XdrWriter, attrs: FileAttributes | null): void {
  if (attrs) {
    writer.writeBool(true);
    writeWccAttr(writer, attrs);
  } else {
    writer.writeBool(false);
  }
}

/** wcc_data = { pre_op_attr; post_op_attr } */
export function writeWccData(
  writer: XdrWriter,
  preAttrs: FileAttributes | null,
  postAttrs: FileAttributes | null,
): void {
  writePreOpAttr(writer, preAttrs);
  writePostOpAttr(writer, postAttrs);
}

/** post_op_fh3 — `bool handle_follows; nfs_fh3 handle` */
export function writePostOpFh(writer: XdrWriter, handle: Uint8Array | null): void {
  if (handle) {
    writer.writeBool(true);
    writer.writeVarOpaque(handle);
  } else {
    writer.writeBool(false);
  }
}
