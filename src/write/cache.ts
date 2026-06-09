/**
 * WriteCache — server-owned UNSTABLE write buffer keyed by fileId.
 *
 * Without this layer the NFS WRITE handler would forward every call, even
 * UNSTABLE ones, to `provider.write` and leave the durability decision to
 * the backend. That makes the UNSTABLE vs FILE_SYNC distinction and the
 * COMMIT contract provider-specific. Per RFC 1813 §3.3.7 and ISSUE-0026 C13,
 * the *server* owns the writeback model: UNSTABLE replies acknowledge without
 * durable persistence, and a later COMMIT (or FILE_SYNC/DATA_SYNC write to
 * the same file) must land every acked byte before returning.
 *
 * Model (per-file):
 *   - UNSTABLE WRITE  -> append {offset, data} to the pending list,
 *                        respond with UNSTABLE, don't call provider
 *   - stable  WRITE   -> drain pending list to provider (FILE_SYNC),
 *                        then forward the current write with its stability
 *   - COMMIT          -> drain pending list, then provider.commit
 *   - SETATTR size    -> drain (or invalidate if truncating to <= 0) so the
 *                        resize sees all acked bytes
 *
 * Ordering: pending writes are replayed in arrival order. Overlapping
 * same-offset writes are coalesced in-place (later wins) so a typical
 * page-overwrite pattern doesn't explode the pending list.
 *
 * Eviction: a soft cap on total pending files protects against runaway
 * memory. The handler layer (see `handleWrite`) checks `isOverCapacity()`
 * before buffering a new fileId and force-flushes `oldestFileId()` via
 * `drainWriteCache` when the cap is reached — `buffer()` itself stays
 * synchronous since flushing requires async provider calls.
 */

import type { FileId } from "../provider/types.ts";

export interface PendingWrite {
  offset: bigint;
  data: Uint8Array;
}

export interface WriteCacheOptions {
  /** Maximum number of distinct files with pending writes. Must be >= 1. Default 1024. */
  maxFiles?: number;
}

export class WriteCache {
  // Use a plain Map; insertion order gives us an LRU-by-arrival for eviction.
  readonly #pending: Map<FileId, PendingWrite[]> = new Map();
  readonly #maxFiles: number;

  constructor(options: WriteCacheOptions = {}) {
    const maxFiles = options.maxFiles ?? 1024;
    if (!Number.isSafeInteger(maxFiles) || maxFiles < 1) {
      throw new RangeError("WriteCache maxFiles must be a positive safe integer");
    }
    this.#maxFiles = maxFiles;
  }

  get size(): number {
    return this.#pending.size;
  }

  /**
   * Buffer an UNSTABLE write. Coalesces against the most recent entry when
   * its offset matches exactly — covers the common "client rewrites the same
   * page multiple times before COMMIT" pattern cheaply. Deeper overlap
   * resolution is left to replay order at drain time.
   */
  buffer(fileId: FileId, offset: bigint, data: Uint8Array): void {
    let list = this.#pending.get(fileId);
    if (!list) {
      list = [];
      this.#pending.set(fileId, list);
    } else {
      // Maps preserve insertion order; touch for LRU.
      this.#pending.delete(fileId);
      this.#pending.set(fileId, list);
    }

    const last = list[list.length - 1];
    if (last && last.offset === offset && last.data.length === data.length) {
      // Exact same slot — overwrite in place.
      last.data = new Uint8Array(data);
    } else {
      list.push({ offset, data: new Uint8Array(data) });
    }
  }

  /** Peek without removing. */
  peek(fileId: FileId): PendingWrite[] | null {
    const list = this.#pending.get(fileId);
    return list && list.length > 0 ? list : null;
  }

  /**
   * Remove and return the pending writes for `fileId`. Returns an empty
   * list (not null) when the file is unknown; simplifies caller code that
   * always "drains then writes".
   */
  take(fileId: FileId): PendingWrite[] {
    const list = this.#pending.get(fileId);
    if (!list) return [];
    this.#pending.delete(fileId);
    return list;
  }

  /** Drop any pending writes for `fileId` without returning them. */
  invalidate(fileId: FileId): void {
    this.#pending.delete(fileId);
  }

  /** Drop everything. Used on daemon-generation rotation and shutdown. */
  clear(): void {
    this.#pending.clear();
  }

  /** Return the oldest buffered file id for opportunistic eviction. */
  oldestFileId(): FileId | null {
    const first = this.#pending.keys().next();
    return first.done ? null : first.value;
  }

  /** True when adding another distinct file would exceed the cap. */
  isOverCapacity(): boolean {
    return this.#pending.size >= this.#maxFiles;
  }
}
