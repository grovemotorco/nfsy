/**
 * HandleCache — bounded LRU `fileId ↔ path` map.
 *
 * Optional helper for providers that don't have native path-to-id resolution
 * (e.g. anything walking a tree on every lookup). The handler layer never
 * touches it — providers wire it in at their own discretion.
 *
 * Capacity is bounded by entry count, not bytes. Eviction is strict LRU:
 * the most recently accessed entry stays warm, the least recently accessed
 * is dropped on overflow. Both directions of the mapping are evicted as a
 * pair so the two indices can never get out of sync.
 *
 * Path strings are stored verbatim — providers that care about
 * normalization (case, NFC) should normalize before insert.
 *
 * Thread-safety: not safe under concurrent mutation. The NfsServer
 * processes RPC calls sequentially per connection and the provider runs
 * single-threaded, so this is fine in practice.
 */

import type { FileId } from "./types.ts";

export interface HandleCacheOptions {
  /** Max entries; default 8192. Once reached, LRU eviction kicks in. */
  capacity?: number;
}

export interface HandleCacheStats {
  size: number;
  capacity: number;
  hits: number;
  misses: number;
}

const DEFAULT_CAPACITY = 8192;

export class HandleCache {
  readonly #capacity: number;
  /** Maps fileId -> path. Map preserves insertion order; we re-insert on access for LRU. */
  readonly #idToPath = new Map<FileId, string>();
  /** Maps path -> fileId. Populated lazily on lookup or eagerly via set(). */
  readonly #pathToId = new Map<string, FileId>();
  #hits = 0;
  #misses = 0;

  constructor(options: HandleCacheOptions = {}) {
    const cap = options.capacity ?? DEFAULT_CAPACITY;
    if (!Number.isInteger(cap) || cap <= 0) {
      throw new Error(`HandleCache capacity must be a positive integer, got ${cap}`);
    }
    this.#capacity = cap;
  }

  get capacity(): number {
    return this.#capacity;
  }

  get size(): number {
    return this.#idToPath.size;
  }

  /**
   * Insert or refresh a (fileId, path) pair. Existing entries with either
   * the same id or the same path are evicted so the indices stay consistent.
   */
  set(fileId: FileId, path: string): void {
    // Reaping any prior bindings first keeps both indices in lock-step;
    // re-mapping a path to a new id (e.g. after rename to a stale name)
    // would otherwise leave a dangling reverse entry.
    const prevPath = this.#idToPath.get(fileId);
    if (prevPath !== undefined && prevPath !== path) {
      this.#pathToId.delete(prevPath);
    }
    const prevId = this.#pathToId.get(path);
    if (prevId !== undefined && prevId !== fileId) {
      this.#idToPath.delete(prevId);
    }

    this.#idToPath.delete(fileId);
    this.#pathToId.delete(path);
    this.#idToPath.set(fileId, path);
    this.#pathToId.set(path, fileId);

    this.#evictIfNeeded();
  }

  /** Resolve fileId → path; refreshes LRU order on hit. */
  getPath(fileId: FileId): string | undefined {
    const path = this.#idToPath.get(fileId);
    if (path === undefined) {
      this.#misses++;
      return undefined;
    }
    this.#hits++;
    // Refresh LRU position (delete + re-insert).
    this.#idToPath.delete(fileId);
    this.#idToPath.set(fileId, path);
    this.#pathToId.delete(path);
    this.#pathToId.set(path, fileId);
    return path;
  }

  /** Resolve path → fileId; refreshes LRU order on hit. */
  getId(path: string): FileId | undefined {
    const id = this.#pathToId.get(path);
    if (id === undefined) {
      this.#misses++;
      return undefined;
    }
    this.#hits++;
    this.#pathToId.delete(path);
    this.#pathToId.set(path, id);
    this.#idToPath.delete(id);
    this.#idToPath.set(id, path);
    return id;
  }

  /** Drop a binding by id. Returns true if anything was evicted. */
  deleteId(fileId: FileId): boolean {
    const path = this.#idToPath.get(fileId);
    if (path === undefined) return false;
    this.#idToPath.delete(fileId);
    this.#pathToId.delete(path);
    return true;
  }

  /** Drop a binding by path. Returns true if anything was evicted. */
  deletePath(path: string): boolean {
    const id = this.#pathToId.get(path);
    if (id === undefined) return false;
    this.#pathToId.delete(path);
    this.#idToPath.delete(id);
    return true;
  }

  /**
   * Rewrite a path prefix — useful when a directory is renamed and every
   * entry beneath it needs to move to the new prefix. Iterates over every
   * cached path; cheap relative to a directory rescan.
   *
   * `oldPrefix` and `newPrefix` should not have trailing slashes.
   */
  renamePrefix(oldPrefix: string, newPrefix: string): void {
    if (oldPrefix === newPrefix) return;
    const oldDir = `${oldPrefix}/`;
    // Snapshot the entries first — mutating the map mid-iteration is unsafe.
    const moves: Array<[FileId, string, string]> = [];
    for (const [path, id] of this.#pathToId) {
      if (path === oldPrefix) {
        moves.push([id, path, newPrefix]);
      } else if (path.startsWith(oldDir)) {
        moves.push([id, path, `${newPrefix}/${path.slice(oldDir.length)}`]);
      }
    }
    for (const [id, oldPath, newPath] of moves) {
      this.#pathToId.delete(oldPath);
      this.#idToPath.delete(id);
      this.#pathToId.set(newPath, id);
      this.#idToPath.set(id, newPath);
    }
  }

  clear(): void {
    this.#idToPath.clear();
    this.#pathToId.clear();
    this.#hits = 0;
    this.#misses = 0;
  }

  stats(): HandleCacheStats {
    return {
      size: this.#idToPath.size,
      capacity: this.#capacity,
      hits: this.#hits,
      misses: this.#misses,
    };
  }

  #evictIfNeeded(): void {
    while (this.#idToPath.size > this.#capacity) {
      // Map iteration order = insertion order, so the first key is the LRU.
      const oldest = this.#idToPath.keys().next().value;
      if (oldest === undefined) break;
      const path = this.#idToPath.get(oldest)!;
      this.#idToPath.delete(oldest);
      this.#pathToId.delete(path);
    }
  }
}
