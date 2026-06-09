/**
 * XDR Writer — RFC 4506
 *
 * Big-endian, 4-byte-aligned. Auto-grows the underlying buffer.
 * Public surface accepts Uint8Array; internally uses DataView for speed.
 */

const INITIAL_SIZE = 4096;
const ZERO_PAD = new Uint8Array(4);

export class XdrWriter {
  #buffer: ArrayBuffer;
  #u8: Uint8Array;
  #view: DataView;
  #offset = 0;

  constructor(initialSize: number = INITIAL_SIZE) {
    this.#buffer = new ArrayBuffer(initialSize);
    this.#u8 = new Uint8Array(this.#buffer);
    this.#view = new DataView(this.#buffer);
  }

  get length(): number {
    return this.#offset;
  }

  #ensure(bytes: number): void {
    const required = this.#offset + bytes;
    if (required <= this.#buffer.byteLength) return;

    let newSize = this.#buffer.byteLength * 2;
    while (newSize < required) newSize *= 2;

    const next = new ArrayBuffer(newSize);
    new Uint8Array(next).set(this.#u8.subarray(0, this.#offset));
    this.#buffer = next;
    this.#u8 = new Uint8Array(this.#buffer);
    this.#view = new DataView(this.#buffer);
  }

  writeInt32(value: number): this {
    this.#ensure(4);
    this.#view.setInt32(this.#offset, value, false);
    this.#offset += 4;
    return this;
  }

  writeUint32(value: number): this {
    this.#ensure(4);
    this.#view.setUint32(this.#offset, value >>> 0, false);
    this.#offset += 4;
    return this;
  }

  writeInt64(value: bigint): this {
    this.#ensure(8);
    this.#view.setBigInt64(this.#offset, value, false);
    this.#offset += 8;
    return this;
  }

  writeUint64(value: bigint): this {
    this.#ensure(8);
    this.#view.setBigUint64(this.#offset, value, false);
    this.#offset += 8;
    return this;
  }

  writeBool(value: boolean): this {
    return this.writeUint32(value ? 1 : 0);
  }

  /** Write fixed-length opaque, padded to 4-byte boundary. */
  writeFixedOpaque(data: Uint8Array): this {
    const pad = (4 - (data.length % 4)) % 4;
    this.#ensure(data.length + pad);
    this.#u8.set(data, this.#offset);
    this.#offset += data.length;
    if (pad > 0) {
      this.#u8.set(ZERO_PAD.subarray(0, pad), this.#offset);
      this.#offset += pad;
    }
    return this;
  }

  /** Write variable-length opaque (length prefix + padded data). */
  writeVarOpaque(data: Uint8Array): this {
    this.writeUint32(data.length);
    return this.writeFixedOpaque(data);
  }

  writeString(value: string): this {
    return this.writeVarOpaque(new TextEncoder().encode(value));
  }

  /** Write raw bytes without XDR framing or padding. */
  writeRawBytes(data: Uint8Array): this {
    this.#ensure(data.length);
    this.#u8.set(data, this.#offset);
    this.#offset += data.length;
    return this;
  }

  writeUint32Array(values: number[]): this {
    this.writeUint32(values.length);
    for (const v of values) this.writeUint32(v);
    return this;
  }

  /** Append another writer's contents. */
  append(other: XdrWriter): this {
    return this.writeRawBytes(other.toBytes());
  }

  /** Returns a view of the written bytes (zero-copy). */
  toBytes(): Uint8Array {
    return this.#u8.subarray(0, this.#offset);
  }

  /** Returns an owned copy of the written bytes. */
  toBytesCopy(): Uint8Array {
    return this.#u8.slice(0, this.#offset);
  }
}
