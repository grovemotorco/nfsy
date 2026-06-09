/**
 * XDR Reader — RFC 4506
 *
 * Big-endian, 4-byte-aligned, with strict bounds checking.
 *
 * Public surface returns Uint8Array. Internally backed by a DataView so the
 * decoder works on any ArrayBufferView (Buffer, Uint8Array, slices).
 */

export class XdrError extends Error {
  override readonly name = "XdrError";
}

const MAX_VAR_OPAQUE = 1024 * 1024 * 1024;

export class XdrReader {
  readonly #view: DataView;
  readonly #u8: Uint8Array;
  #offset = 0;

  constructor(buffer: ArrayBufferView, byteOffset = 0) {
    this.#view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
    this.#u8 = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
    this.#offset = byteOffset;
    if (this.#offset < 0 || this.#offset > this.#view.byteLength) {
      throw new XdrError(`Invalid initial offset ${byteOffset}`);
    }
  }

  get position(): number {
    return this.#offset;
  }

  get remaining(): number {
    return this.#view.byteLength - this.#offset;
  }

  get byteLength(): number {
    return this.#view.byteLength;
  }

  #ensure(bytes: number): void {
    if (this.remaining < bytes) {
      throw new XdrError(
        `Buffer underrun: need ${bytes} bytes at offset ${this.#offset}, have ${this.remaining}`,
      );
    }
  }

  readInt32(): number {
    this.#ensure(4);
    const v = this.#view.getInt32(this.#offset, false);
    this.#offset += 4;
    return v;
  }

  readUint32(): number {
    this.#ensure(4);
    const v = this.#view.getUint32(this.#offset, false);
    this.#offset += 4;
    return v;
  }

  readInt64(): bigint {
    this.#ensure(8);
    const v = this.#view.getBigInt64(this.#offset, false);
    this.#offset += 8;
    return v;
  }

  readUint64(): bigint {
    this.#ensure(8);
    const v = this.#view.getBigUint64(this.#offset, false);
    this.#offset += 8;
    return v;
  }

  readBool(): boolean {
    const v = this.readUint32();
    if (v !== 0 && v !== 1) {
      throw new XdrError(`Invalid bool value ${v} at offset ${this.#offset - 4}`);
    }
    return v === 1;
  }

  /**
   * Read fixed-length opaque data (no length prefix).
   * Reads `length` bytes and skips XDR padding to next 4-byte boundary.
   */
  readFixedOpaque(length: number): Uint8Array {
    if (length < 0) {
      throw new XdrError(`Negative length ${length}`);
    }
    const padded = (length + 3) & ~3;
    this.#ensure(padded);
    const out = this.#u8.slice(this.#offset, this.#offset + length);
    this.#offset += padded;
    return out;
  }

  /**
   * Read variable-length opaque data (with length prefix).
   * Pads to 4-byte boundary.
   */
  readVarOpaque(maxLength = MAX_VAR_OPAQUE): Uint8Array {
    const length = this.readUint32();
    if (length > maxLength) {
      throw new XdrError(`Variable opaque length ${length} exceeds maximum ${maxLength}`);
    }
    return this.readFixedOpaque(length);
  }

  readString(maxLength = MAX_VAR_OPAQUE): string {
    const data = this.readVarOpaque(maxLength);
    return new TextDecoder("utf-8", { fatal: false }).decode(data);
  }

  /** Read raw bytes without XDR framing or padding. */
  readRawBytes(length: number): Uint8Array {
    this.#ensure(length);
    const out = this.#u8.slice(this.#offset, this.#offset + length);
    this.#offset += length;
    return out;
  }

  readUint32Array(): number[] {
    const length = this.readUint32();
    if (length > 1024) {
      throw new XdrError(`uint32[] length ${length} exceeds reasonable limit`);
    }
    const out: number[] = [];
    for (let i = 0; i < length; i++) {
      out.push(this.readUint32());
    }
    return out;
  }

  skip(bytes: number): void {
    this.#ensure(bytes);
    this.#offset += bytes;
  }
}
