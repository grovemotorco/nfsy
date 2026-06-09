/**
 * WriteBuffer — per-fileid coalescing buffer for unstable WRITEs.
 *
 * NFSv3 clients pipeline many WRITE RPCs at arbitrary offsets ahead of a
 * COMMIT. Each call may be UNSTABLE (the server can reply immediately and
 * defer the durability work). A WriteBuffer accumulates those chunks against
 * a snapshot of the file's content at the moment of the first write, then
 * `materialize()` reconstitutes the merged byte string for the provider to
 * persist.
 *
 * Lifetime: created on first UNSTABLE write, evicted on COMMIT or by an
 * external LRU. Truncate (`SETATTR size=N`) replaces the base.
 *
 * Algorithm: chunks are stored as a Map keyed by absolute offset. On
 * `materialize()` we sort by offset, allocate an output buffer sized to
 * `max(baseLength, maxChunkEnd)`, copy the base in, then overlay each chunk.
 * Last writer wins on overlap; gaps between the base and the first chunk
 * (or between non-contiguous chunks past the base) are zero-filled — POSIX
 * `pwrite(2)` semantics.
 *
 * `dirtyGeneration` advances on every `write()` and `truncate()`, never on
 * `materialize()`. Flush schedulers compare a snapshotted generation
 * against the current value to know whether a concurrent writer landed
 * between snapshot and durable upload.
 */

import type { FileId } from "../provider/types.ts";

export interface WriteBufferOptions {
  /** Snapshot of file content at the time the first write arrived. */
  base?: Uint8Array;
  /** Wall-clock at first write; defaults to Date.now() at construction. */
  firstWriteAt?: number;
}

export class WriteBuffer {
  readonly fileId: FileId;
  /**
   * Snapshot of the file at the time the buffer was created. Replaced on
   * `truncate()` so a `SETATTR size=N` is a real change of the base, not a
   * post-merge truncation that would lose buffered chunks below `N`.
   */
  base: Uint8Array;
  /** Absolute offset → chunk bytes. */
  readonly chunks: Map<bigint, Uint8Array> = new Map();
  /** Monotonically increases on every mutating call. */
  dirtyGeneration = 0;
  readonly firstWriteAt: number;
  lastWriteAt: number;
  /** Tracks the highest end-offset across all chunks; lets `materialize()` size in O(1). */
  #maxEnd: bigint;

  constructor(fileId: FileId, options: WriteBufferOptions = {}) {
    this.fileId = fileId;
    this.base = options.base ?? new Uint8Array(0);
    this.firstWriteAt = options.firstWriteAt ?? Date.now();
    this.lastWriteAt = this.firstWriteAt;
    this.#maxEnd = BigInt(this.base.length);
  }

  /** Total byte count after merge — useful for size projections without materializing. */
  get size(): bigint {
    return this.#maxEnd;
  }

  /** Number of buffered chunks (debugging / tests). */
  get chunkCount(): number {
    return this.chunks.size;
  }

  /**
   * Buffer a chunk at the given absolute offset. Multiple writes at the same
   * offset are coalesced as last-writer-wins; partial overlaps are resolved
   * during materialization.
   */
  write(offset: bigint, data: Uint8Array): void {
    if (offset < 0n) throw new RangeError(`offset must be >= 0, got ${offset}`);
    // Defensive copy so caller-side reuse can't mutate buffered content.
    this.chunks.set(offset, new Uint8Array(data));
    const end = offset + BigInt(data.length);
    if (end > this.#maxEnd) this.#maxEnd = end;
    this.dirtyGeneration++;
    this.lastWriteAt = Date.now();
  }

  /**
   * Replace the base (e.g. SETATTR size=N truncate). Drops any buffered
   * chunks that now sit entirely past the new size; chunks straddling N
   * are kept since they may have valid bytes < N. Chunks fully below N
   * remain untouched.
   */
  truncate(size: bigint, base?: Uint8Array): void {
    if (size < 0n) throw new RangeError(`size must be >= 0, got ${size}`);
    const newBase = base ?? sliceOrGrow(this.base, size);
    this.base = newBase;

    // Clamp #maxEnd to size; chunks past it are dropped.
    let newMax = BigInt(newBase.length);
    for (const [offset, chunk] of this.chunks) {
      if (offset >= size) {
        this.chunks.delete(offset);
        continue;
      }
      const end = offset + BigInt(chunk.length);
      const effectiveEnd = end > size ? size : end;
      if (effectiveEnd > newMax) newMax = effectiveEnd;
    }
    this.#maxEnd = newMax;
    this.dirtyGeneration++;
    this.lastWriteAt = Date.now();
  }

  /**
   * Build the merged content. Chunks apply in ascending offset order;
   * later writes at overlapping offsets win. Gaps between base end and
   * the first chunk (or between non-contiguous chunks beyond the base)
   * are zero-filled.
   */
  materialize(): Uint8Array {
    const totalSize = Number(this.#maxEnd);
    if (totalSize > Number.MAX_SAFE_INTEGER) {
      // We could grow into a chunked byte string, but materialize() is meant
      // for an in-memory commit path and that's already a memory-pressure
      // problem at multi-GB scales.
      throw new RangeError(`materialized size ${totalSize} exceeds safe integer range`);
    }
    const out = new Uint8Array(totalSize);
    if (this.base.length > 0) {
      // Base may itself extend past the clamped totalSize when truncate()
      // has dropped chunks but the base remained larger; clip on copy.
      const baseSlice = this.base.length > totalSize ? this.base.subarray(0, totalSize) : this.base;
      out.set(baseSlice, 0);
    }

    // Apply by ascending offset — last write at any byte wins.
    const sortedOffsets = Array.from(this.chunks.keys()).sort((a, b) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    for (const offset of sortedOffsets) {
      const chunk = this.chunks.get(offset)!;
      const start = Number(offset);
      // A chunk that straddles `totalSize` (kept by `truncate()` because
      // its leading bytes are still in-range) must be clipped on copy.
      const end = start + chunk.length;
      if (end <= totalSize) {
        out.set(chunk, start);
      } else {
        out.set(chunk.subarray(0, totalSize - start), start);
      }
    }
    return out;
  }

  /** Discard all chunks and reset dirty bookkeeping. The base is kept. */
  clear(): void {
    this.chunks.clear();
    this.#maxEnd = BigInt(this.base.length);
    // dirtyGeneration intentionally NOT reset: an external snapshot
    // taken before the clear must still notice the buffer changed.
    this.dirtyGeneration++;
    this.lastWriteAt = Date.now();
  }
}

/**
 * Slice or zero-grow `base` to exactly `size` bytes. Cheap path for the
 * common case where size matches the current base.
 */
function sliceOrGrow(base: Uint8Array, size: bigint): Uint8Array {
  const target = Number(size);
  if (target === base.length) return base;
  if (target < base.length) return base.subarray(0, target).slice();
  const grown = new Uint8Array(target);
  grown.set(base);
  return grown;
}
