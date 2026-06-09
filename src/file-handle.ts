/**
 * File-handle codec — self-validating 20-byte NFSv3 fhandle3 payload.
 *
 * Layout (big-endian):
 *   0      magic       0x47 ('G'). Cheap sentinel so a handle from an
 *                      unrelated server, a kernel-side scribble, or raw
 *                      garbage can be detected as BADHANDLE rather than
 *                      silently treated as STALE.
 *   1      version     0x01 for this layout. Future revisions bump this;
 *                      unknown versions are BADHANDLE.
 *   2..9   serverId    8-byte daemon generation. A mismatch is STALE —
 *                      the handle is well-formed but belongs to a prior
 *                      incarnation of the server.
 *   10..17 fileId      8-byte provider-opaque id.
 *   18..19 crc16       CRC-16/CCITT over bytes 0..17. Catches truncation
 *                      or bit-rot inside a handle that otherwise looks
 *                      plausibly current-generation.
 *
 * On daemon restart the server re-rolls `serverId`, so all outstanding
 * handles return STALE without per-handle generation tracking.
 */

import { FH_BYTES } from "./nfs/types.ts";

export const FH_MAGIC = 0x47;
export const FH_VERSION = 0x01;

export type HandleDecode =
  | { kind: "ok"; id: bigint }
  /** Handle is well-formed but belongs to a previous daemon generation. */
  | { kind: "stale" }
  /** Handle is malformed: wrong length, magic, version, or checksum. */
  | { kind: "bad" };

export interface FileHandleCodec {
  /** Encode a fileId into a 20-byte handle. */
  encode(fileId: bigint): Uint8Array;
  /**
   * Structured decode. Distinguishes a current-generation handle from a
   * prior-generation (STALE) handle or a malformed (BADHANDLE) one.
   */
  decode(handle: Uint8Array): HandleDecode;
}

export function makeFileHandleCodec(serverId: Uint8Array): FileHandleCodec {
  if (serverId.length !== 8) {
    throw new Error(`serverId must be 8 bytes, got ${serverId.length}`);
  }
  // Defensive copy — the codec owns its serverId reference.
  const serverIdCopy = new Uint8Array(serverId);

  return {
    encode(fileId: bigint): Uint8Array {
      const out = new Uint8Array(FH_BYTES);
      out[0] = FH_MAGIC;
      out[1] = FH_VERSION;
      out.set(serverIdCopy, 2);
      new DataView(out.buffer).setBigUint64(10, fileId, false);
      const crc = crc16(out.subarray(0, 18));
      out[18] = (crc >>> 8) & 0xff;
      out[19] = crc & 0xff;
      return out;
    },
    decode(handle: Uint8Array): HandleDecode {
      if (handle.length !== FH_BYTES) return { kind: "bad" };
      if (handle[0] !== FH_MAGIC) return { kind: "bad" };
      if (handle[1] !== FH_VERSION) return { kind: "bad" };
      const expectedCrc = (handle[18] << 8) | handle[19];
      if (crc16(handle.subarray(0, 18)) !== expectedCrc) return { kind: "bad" };
      for (let i = 0; i < 8; i++) {
        if (handle[2 + i] !== serverIdCopy[i]) return { kind: "stale" };
      }
      const id = new DataView(handle.buffer, handle.byteOffset, handle.byteLength).getBigUint64(
        10,
        false,
      );
      return { kind: "ok", id };
    },
  };
}

/** Generate an 8-byte server identifier from current time + random bytes. */
export function generateServerId(): Uint8Array {
  const out = new Uint8Array(8);
  const view = new DataView(out.buffer);
  view.setUint32(0, (Date.now() / 1000) >>> 0, false);
  view.setUint32(4, Math.floor(Math.random() * 0xffffffff) >>> 0, false);
  return out;
}

/** Generate an 8-byte write verifier. Distinct from serverId. */
export function generateWriteVerifier(): Uint8Array {
  const out = new Uint8Array(8);
  const view = new DataView(out.buffer);
  view.setUint32(0, Math.floor(Math.random() * 0xffffffff) >>> 0, false);
  view.setUint32(4, Math.floor(Math.random() * 0xffffffff) >>> 0, false);
  return out;
}

/**
 * CRC-16/CCITT-FALSE — poly 0x1021, init 0xFFFF, no reflection, no xorout.
 * Small and dependency-free; sufficient for the 18-byte handle body.
 */
function crc16(bytes: Uint8Array): number {
  let crc = 0xffff;
  for (let i = 0; i < bytes.length; i++) {
    crc ^= bytes[i] << 8;
    for (let b = 0; b < 8; b++) {
      crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc;
}
