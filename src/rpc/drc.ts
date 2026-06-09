/**
 * DuplicateRequestCache — retransmit-window cache of replies to mutating RPCs.
 *
 * NFSv3 mutating procedures (SETATTR, WRITE, CREATE, MKDIR, SYMLINK, MKNOD,
 * REMOVE, RMDIR, RENAME, LINK, COMMIT) are not idempotent. A lost reply will
 * cause the client to retransmit the same xid; without a DRC the server would
 * apply the side effect twice (double REMOVE -> NOENT, double RENAME -> NOENT,
 * double CREATE(UNCHECKED) -> truncating re-create, etc.).
 *
 * This cache holds the last N mutating request keys across the server's active
 * retransmit window; on a cache hit the prior reply is re-emitted verbatim.
 * Concurrent retransmits of an in-flight request share a single `pending`
 * promise so the handler only runs once.
 *
 * Scope: server-lifetime, bounded by TTL + LRU. Retransmits may arrive on a new
 * TCP connection after the client gives up on the original socket, so the DRC
 * must outlive any single connection. The cache key includes the current server
 * generation, client identity, and a fingerprint of the encoded procedure args
 * to avoid replaying replies across daemon restarts or xid collisions.
 */

import { NFS_PROGRAM } from "../nfs/types.ts";

const NFSPROC3_SETATTR = 2;
const NFSPROC3_WRITE = 7;
const NFSPROC3_CREATE = 8;
const NFSPROC3_MKDIR = 9;
const NFSPROC3_SYMLINK = 10;
const NFSPROC3_MKNOD = 11;
const NFSPROC3_REMOVE = 12;
const NFSPROC3_RMDIR = 13;
const NFSPROC3_RENAME = 14;
const NFSPROC3_LINK = 15;
const NFSPROC3_COMMIT = 21;

const MUTATING_NFS_PROCS = new Set<number>([
  NFSPROC3_SETATTR,
  NFSPROC3_WRITE,
  NFSPROC3_CREATE,
  NFSPROC3_MKDIR,
  NFSPROC3_SYMLINK,
  NFSPROC3_MKNOD,
  NFSPROC3_REMOVE,
  NFSPROC3_RMDIR,
  NFSPROC3_RENAME,
  NFSPROC3_LINK,
  NFSPROC3_COMMIT,
]);

export function isMutatingCall(program: number, procedure: number): boolean {
  return program === NFS_PROGRAM && MUTATING_NFS_PROCS.has(procedure);
}

interface Entry {
  /** Completed reply bytes, once the original dispatch resolved. */
  reply?: Uint8Array;
  /** In-flight promise; a concurrent retransmit awaits the same result. */
  pending?: Promise<Uint8Array>;
  lastUsed: number;
  expiresAt: number;
}

export interface DuplicateRequestCacheOptions {
  maxEntries?: number;
  /**
   * Retain completed replies only for the client's retransmit window.
   * Prevents stale xid reuse from replaying an old reply indefinitely.
   */
  ttlMs?: number;
  /** Test seam for time-based expiry. */
  now?: () => number;
}

export class DuplicateRequestCache {
  readonly #entries = new Map<string, Entry>();
  readonly #maxEntries: number;
  readonly #ttlMs: number;
  readonly #now: () => number;
  #tick = 0;

  constructor(options: DuplicateRequestCacheOptions = {}) {
    this.#maxEntries = options.maxEntries ?? 64;
    this.#ttlMs = options.ttlMs ?? 30_000;
    this.#now = options.now ?? (() => Date.now());
  }

  key(
    serverGeneration: string,
    clientId: string,
    xid: number,
    program: number,
    version: number,
    procedure: number,
    bodyFingerprint = "",
  ): string {
    // xid is only meaningful within a client's retransmit window. Fold in
    // the daemon generation, client identity, version, and a stable
    // fingerprint of the encoded procedure args so a later logically-different
    // request cannot accidentally replay the old reply.
    return `${serverGeneration}|${clientId}|${xid}|${program}|${version}|${procedure}|${bodyFingerprint}`;
  }

  /**
   * Returns the cached reply bytes, the in-flight Promise, or null if not
   * present. Callers must handle both forms.
   */
  lookup(key: string): Uint8Array | Promise<Uint8Array> | null {
    const hit = this.#entries.get(key);
    if (!hit) return null;
    if (hit.reply && hit.expiresAt <= this.#now()) {
      this.#entries.delete(key);
      return null;
    }
    hit.lastUsed = ++this.#tick;
    if (hit.reply) return hit.reply;
    if (hit.pending) return hit.pending;
    return null;
  }

  /** Mark a request as in-flight so concurrent retransmits await it. */
  beginPending(key: string, pending: Promise<Uint8Array>): void {
    this.#evictIfNeeded();
    this.#entries.set(key, {
      pending,
      lastUsed: ++this.#tick,
      expiresAt: this.#now() + this.#ttlMs,
    });
  }

  /** Transition a pending entry into a completed reply. */
  complete(key: string, reply: Uint8Array): void {
    const hit = this.#entries.get(key);
    if (!hit) {
      this.#evictIfNeeded();
      this.#entries.set(key, {
        reply,
        lastUsed: ++this.#tick,
        expiresAt: this.#now() + this.#ttlMs,
      });
      return;
    }
    hit.reply = reply;
    hit.pending = undefined;
    hit.lastUsed = ++this.#tick;
    hit.expiresAt = this.#now() + this.#ttlMs;
  }

  /**
   * Drop an in-flight entry because the dispatch threw. A future retransmit
   * will then re-run the handler instead of replaying a non-existent reply.
   */
  abort(key: string): void {
    const hit = this.#entries.get(key);
    if (hit && !hit.reply) this.#entries.delete(key);
  }

  /** Approximate LRU eviction; in-flight entries are never evicted. */
  #evictIfNeeded(): void {
    this.#evictExpired();
    if (this.#entries.size < this.#maxEntries) return;
    let oldestKey: string | null = null;
    let oldestTick = Number.POSITIVE_INFINITY;
    for (const [k, v] of this.#entries) {
      if (v.pending) continue;
      if (v.lastUsed < oldestTick) {
        oldestTick = v.lastUsed;
        oldestKey = k;
      }
    }
    if (oldestKey !== null) this.#entries.delete(oldestKey);
  }

  #evictExpired(): void {
    const now = this.#now();
    for (const [key, entry] of this.#entries) {
      if (entry.reply && entry.expiresAt <= now) {
        this.#entries.delete(key);
      }
    }
  }
}
