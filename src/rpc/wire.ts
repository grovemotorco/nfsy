/**
 * RPC record marking — RFC 5531 §11
 *
 * Each TCP record is one or more fragments.
 * Each fragment header is 4 bytes:
 *   bit 31  — last-fragment flag
 *   bits 0..30 — fragment length
 */

const LAST_FRAGMENT_BIT = 0x80000000;
const LENGTH_MASK = 0x7fffffff;

export class RecordAssembler {
  #fragments: Uint8Array[] = [];
  #buffer: Uint8Array = new Uint8Array(0);
  #expectedLength = 0;
  #isLastFragment = false;
  #headerRead = false;

  /**
   * Feed bytes into the assembler. Returns any complete records that
   * became available. Multiple records can come out of a single feed call.
   */
  feed(data: Uint8Array): Uint8Array[] {
    const records: Uint8Array[] = [];

    if (this.#buffer.length === 0) {
      this.#buffer = data;
    } else {
      const merged = new Uint8Array(this.#buffer.length + data.length);
      merged.set(this.#buffer, 0);
      merged.set(data, this.#buffer.length);
      this.#buffer = merged;
    }

    for (;;) {
      if (!this.#headerRead) {
        if (this.#buffer.length < 4) break;
        const header = new DataView(this.#buffer.buffer, this.#buffer.byteOffset, 4).getUint32(
          0,
          false,
        );
        this.#isLastFragment = (header & LAST_FRAGMENT_BIT) !== 0;
        this.#expectedLength = header & LENGTH_MASK;
        this.#headerRead = true;
        this.#buffer = this.#buffer.subarray(4);
      }

      if (this.#buffer.length < this.#expectedLength) break;

      const fragment = this.#buffer.subarray(0, this.#expectedLength);
      this.#buffer = this.#buffer.subarray(this.#expectedLength);
      this.#fragments.push(fragment);
      this.#headerRead = false;

      if (this.#isLastFragment) {
        records.push(concatU8(this.#fragments));
        this.#fragments = [];
      }
    }

    return records;
  }

  reset(): void {
    this.#fragments = [];
    this.#buffer = new Uint8Array(0);
    this.#expectedLength = 0;
    this.#isLastFragment = false;
    this.#headerRead = false;
  }
}

function concatU8(parts: Uint8Array[]): Uint8Array {
  if (parts.length === 1) return new Uint8Array(parts[0]!);
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

/** Wrap a payload as a single-fragment, last-fragment record. */
export function frameRecord(data: Uint8Array): Uint8Array {
  const out = new Uint8Array(4 + data.length);
  const header = (LAST_FRAGMENT_BIT | data.length) >>> 0;
  new DataView(out.buffer).setUint32(0, header, false);
  out.set(data, 4);
  return out;
}
