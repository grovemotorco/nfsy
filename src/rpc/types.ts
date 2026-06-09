/**
 * ONC RPC v2 — RFC 5531
 *
 * Constants, types, and call/reply codecs.
 */

import { XdrReader } from "../xdr/reader.ts";
import { XdrWriter } from "../xdr/writer.ts";

export const RPC_VERSION = 2;

export const MSG_CALL = 0;
export const MSG_REPLY = 1;

export const MSG_ACCEPTED = 0;
export const MSG_DENIED = 1;

export const ACCEPT_SUCCESS = 0;
export const ACCEPT_PROG_UNAVAIL = 1;
export const ACCEPT_PROG_MISMATCH = 2;
export const ACCEPT_PROC_UNAVAIL = 3;
export const ACCEPT_GARBAGE_ARGS = 4;
export const ACCEPT_SYSTEM_ERR = 5;

export const REJECT_RPC_MISMATCH = 0;
export const REJECT_AUTH_ERROR = 1;

export const AUTH_NONE = 0;
export const AUTH_SYS = 1;
export const AUTH_SHORT = 2;
export const AUTH_DH = 3;

// auth_stat — RFC 5531 §9.2. Sent back when the server rejects a call
// because its credentials are invalid or too weak for the operation.
export const AUTH_BADCRED = 1;
export const AUTH_REJECTEDCRED = 2;
export const AUTH_BADVERF = 3;
export const AUTH_REJECTEDVERF = 4;
export const AUTH_TOOWEAK = 5;

export interface OpaqueAuth {
  flavor: number;
  body: Uint8Array;
}

export interface AuthSys {
  stamp: number;
  machineName: string;
  uid: number;
  gid: number;
  gids: number[];
}

export interface RpcCall {
  xid: number;
  body: {
    rpcVersion: number;
    program: number;
    version: number;
    procedure: number;
    credentials: OpaqueAuth;
    verifier: OpaqueAuth;
  };
}

const EMPTY = new Uint8Array(0);

export function nullAuth(): OpaqueAuth {
  return { flavor: AUTH_NONE, body: EMPTY };
}

export function readOpaqueAuth(reader: XdrReader): OpaqueAuth {
  const flavor = reader.readUint32();
  const body = reader.readVarOpaque(400);
  return { flavor, body };
}

export function writeOpaqueAuth(writer: XdrWriter, auth: OpaqueAuth): void {
  writer.writeUint32(auth.flavor);
  writer.writeVarOpaque(auth.body);
}

export function readAuthSys(body: Uint8Array): AuthSys {
  const r = new XdrReader(body);
  const decoded = {
    stamp: r.readUint32(),
    machineName: r.readString(255),
    uid: r.readUint32(),
    gid: r.readUint32(),
    gids: r.readUint32Array(),
  };
  // Trailing bytes after a well-formed AUTH_SYS record indicate a malformed
  // credential — reject rather than silently truncate.
  if (r.remaining !== 0) {
    throw new Error(`AUTH_SYS body has ${r.remaining} trailing bytes`);
  }
  return decoded;
}

export function parseRpcCall(reader: XdrReader): RpcCall {
  const xid = reader.readUint32();
  const msgType = reader.readUint32();
  if (msgType !== MSG_CALL) {
    throw new Error(`Expected CALL message, got ${msgType}`);
  }
  return {
    xid,
    body: {
      rpcVersion: reader.readUint32(),
      program: reader.readUint32(),
      version: reader.readUint32(),
      procedure: reader.readUint32(),
      credentials: readOpaqueAuth(reader),
      verifier: readOpaqueAuth(reader),
    },
  };
}

export function writeAcceptedReplyHeader(writer: XdrWriter, xid: number, status: number): void {
  writer.writeUint32(xid);
  writer.writeUint32(MSG_REPLY);
  writer.writeUint32(MSG_ACCEPTED);
  writeOpaqueAuth(writer, nullAuth());
  writer.writeUint32(status);
}

export function writeSuccessReplyHeader(writer: XdrWriter, xid: number): void {
  writeAcceptedReplyHeader(writer, xid, ACCEPT_SUCCESS);
}

export function writeProgUnavailReply(writer: XdrWriter, xid: number): void {
  writeAcceptedReplyHeader(writer, xid, ACCEPT_PROG_UNAVAIL);
}

export function writeProgMismatchReply(
  writer: XdrWriter,
  xid: number,
  low: number,
  high: number,
): void {
  writeAcceptedReplyHeader(writer, xid, ACCEPT_PROG_MISMATCH);
  writer.writeUint32(low);
  writer.writeUint32(high);
}

export function writeProcUnavailReply(writer: XdrWriter, xid: number): void {
  writeAcceptedReplyHeader(writer, xid, ACCEPT_PROC_UNAVAIL);
}

export function writeGarbageArgsReply(writer: XdrWriter, xid: number): void {
  writeAcceptedReplyHeader(writer, xid, ACCEPT_GARBAGE_ARGS);
}

export function writeSystemErrReply(writer: XdrWriter, xid: number): void {
  writeAcceptedReplyHeader(writer, xid, ACCEPT_SYSTEM_ERR);
}

export function writeRpcMismatchReply(writer: XdrWriter, xid: number, low = 2, high = 2): void {
  writer.writeUint32(xid);
  writer.writeUint32(MSG_REPLY);
  writer.writeUint32(MSG_DENIED);
  writer.writeUint32(REJECT_RPC_MISMATCH);
  writer.writeUint32(low);
  writer.writeUint32(high);
}

/**
 * MSG_DENIED / AUTH_ERROR reply. `authStat` is one of AUTH_BADCRED,
 * AUTH_REJECTEDCRED, AUTH_BADVERF, AUTH_REJECTEDVERF, AUTH_TOOWEAK.
 */
export function writeAuthErrorReply(writer: XdrWriter, xid: number, authStat: number): void {
  writer.writeUint32(xid);
  writer.writeUint32(MSG_REPLY);
  writer.writeUint32(MSG_DENIED);
  writer.writeUint32(REJECT_AUTH_ERROR);
  writer.writeUint32(authStat);
}
