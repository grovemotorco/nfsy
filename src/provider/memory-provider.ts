/**
 * MemoryProvider — in-memory `FileSystemProvider` for tests and examples.
 *
 * Self-consistent, snappy. Implements the full provider contract including
 * write, commit, all create modes, sattrguard3, symlink, and rename.
 *
 * - cookieVerifier: per-directory monotonically advancing structural counter,
 *   serialized big-endian into 8 bytes. Mutations to a directory's children
 *   bump the counter; retrieval with a stale verifier throws NFS3ERR_BAD_COOKIE
 *   so the handler can surface it cleanly. Wall-clock-collisions never occur.
 * - createVerifier storage: keyed by (parentId, name, verifier-bytes).
 *   Repeating CREATE EXCLUSIVE with the same verifier returns the existing
 *   handle; mismatched verifier returns NFS3ERR_EXIST.
 * - ctime: monotonic per-node counter so sattrguard3 always works.
 * - rotateGeneration() simulates a daemon restart: re-rolls serverId and
 *   writeVerifier so existing file handles return NFS3ERR_STALE.
 */

import { generateServerId, generateWriteVerifier } from "../file-handle.ts";
import type {
  Capabilities,
  ChangeEvent,
  CookieVerifier,
  CreateMode,
  DirEntry,
  FileAttributes,
  FileId,
  FileSystemProvider,
  FsFeatures,
  NfsTime,
  ReadDirResult,
  SetAttr,
  WriteResult,
  WriteStability,
  WriteVerifier,
} from "./types.ts";

interface MemNode {
  id: FileId;
  type: "regular" | "directory" | "symlink";
  parentId: FileId | null;
  mode: number;
  uid: number;
  gid: number;
  atime: NfsTime;
  mtime: NfsTime;
  ctime: NfsTime;
  /** Regular file content. */
  content: Uint8Array | null;
  /** Symlink target. */
  linkTarget: string | null;
  /** Directory entries: name -> id. */
  children: Map<string, FileId> | null;
  /** EXCLUSIVE creates: verifier hex -> existing matching id (idempotent). */
  excVerifiers: Map<string, FileId> | null;
  /**
   * Per-directory structural change counter. Bumped on any add, remove, or
   * rename of children. Embedded into the cookie verifier so any READDIR
   * cursor issued before a mutation is rejected with NFS3ERR_BAD_COOKIE.
   * Unused for non-directory nodes (kept at 0).
   */
  changeCounter: number;
}

export interface MemoryProviderOptions {
  capabilities?: Capabilities;
  /** Initial layout: { 'a.txt': 'hi', 'dir/b.txt': 'B' }. */
  initial?: Record<string, string | Uint8Array>;
  /** Override server identity (8 bytes). Defaults to random. */
  serverId?: Uint8Array;
  /** Override write verifier (8 bytes). Defaults to random. */
  writeVerifier?: Uint8Array;
  /** Optional feature flags surfaced through FSINFO and handler gates. */
  features?: FsFeatures;
  /**
   * Default owner uid for the root directory and any node created without an
   * explicit `attrs.uid` (CREATE, MKDIR, SYMLINK, seeded files). Defaults to
   * the running process's uid (`process.getuid?.() ?? 0`). On macOS the kernel
   * NFS client performs local POSIX permission checks against the *file's*
   * uid, so leaving this at 0 makes a loopback mount appear empty to anyone
   * but root — including sandboxed apps like Cursor / VSCode that don't run as
   * root and can't be granted permission via TCC. Override to `0` to keep the
   * old behaviour, or to any other uid for tests that care about ownership.
   */
  defaultUid?: number;
  /** Default owner gid; see `defaultUid`. Defaults to `process.getgid?.() ?? 0`. */
  defaultGid?: number;
}

export class MemoryProvider implements FileSystemProvider {
  readonly capabilities: Capabilities;
  readonly features?: FsFeatures;
  readonly serverId: Uint8Array;
  writeVerifier: WriteVerifier;

  readonly #nodes = new Map<FileId, MemNode>();
  readonly #listeners = new Set<(e: ChangeEvent) => void>();
  #nextId = 2n;
  readonly #rootId: FileId = 1n;
  /** Monotonic counter so concurrent writes never produce duplicate ctimes. */
  #ctimeCounter = 1;
  /** Owner uid stamped onto nodes that don't carry an explicit one. */
  readonly #defaultUid: number;
  /** Owner gid stamped onto nodes that don't carry an explicit one. */
  readonly #defaultGid: number;

  constructor(opts: MemoryProviderOptions = {}) {
    this.capabilities = opts.capabilities ?? "read-write";
    this.features = opts.features ? { ...opts.features } : undefined;
    this.serverId = opts.serverId ? new Uint8Array(opts.serverId) : generateServerId();
    this.writeVerifier = opts.writeVerifier
      ? new Uint8Array(opts.writeVerifier)
      : generateWriteVerifier();
    this.#defaultUid = opts.defaultUid ?? process.getuid?.() ?? 0;
    this.#defaultGid = opts.defaultGid ?? process.getgid?.() ?? 0;

    // Root directory.
    const now = nowNfsTime();
    this.#nodes.set(this.#rootId, {
      id: this.#rootId,
      type: "directory",
      parentId: null,
      mode: 0o755,
      uid: this.#defaultUid,
      gid: this.#defaultGid,
      atime: now,
      mtime: now,
      ctime: this.#advanceCtime(),
      content: null,
      linkTarget: null,
      children: new Map(),
      excVerifiers: new Map(),
      changeCounter: 0,
    });

    if (opts.initial) {
      for (const [path, body] of Object.entries(opts.initial)) {
        const data = typeof body === "string" ? new TextEncoder().encode(body) : body;
        this.#seedFile(path, data);
      }
    }
  }

  rootId(): FileId {
    return this.#rootId;
  }

  async lookup(dirId: FileId, name: string): Promise<FileId | null> {
    const dir = this.#nodes.get(dirId);
    if (!dir || dir.type !== "directory" || !dir.children) return null;
    if (name === "..") return dir.parentId ?? this.#rootId;
    return dir.children.get(name) ?? null;
  }

  async getattr(id: FileId): Promise<FileAttributes | null> {
    const n = this.#nodes.get(id);
    if (!n) return null;
    return this.#fattr(n);
  }

  async setattr(id: FileId, attrs: SetAttr, guardCtime?: NfsTime): Promise<FileAttributes | null> {
    const n = this.#nodes.get(id);
    if (!n) return null;
    if (guardCtime && !sameNfsTime(guardCtime, n.ctime)) {
      // sattrguard3 mismatch.
      throw new (class extends Error {
        readonly status = 10002; // NFS3ERR_NOT_SYNC
      })();
    }

    if (attrs.mode !== undefined) n.mode = attrs.mode;
    if (attrs.uid !== undefined) n.uid = attrs.uid;
    if (attrs.gid !== undefined) n.gid = attrs.gid;
    if (attrs.size !== undefined && n.type === "regular") {
      const target = Number(attrs.size);
      const existing = n.content ?? new Uint8Array(0);
      if (target === existing.length) {
        // No-op
      } else if (target < existing.length) {
        n.content = existing.subarray(0, target).slice();
      } else {
        const grown = new Uint8Array(target);
        grown.set(existing);
        n.content = grown;
      }
      n.mtime = nowNfsTime();
    }
    if (attrs.atime === "server-time") n.atime = nowNfsTime();
    else if (attrs.atime) n.atime = attrs.atime;
    if (attrs.mtime === "server-time") n.mtime = nowNfsTime();
    else if (attrs.mtime) n.mtime = attrs.mtime;

    n.ctime = this.#advanceCtime();
    return this.#fattr(n);
  }

  async read(
    id: FileId,
    offset: bigint,
    count: number,
  ): Promise<{ data: Uint8Array; eof: boolean } | null> {
    const n = this.#nodes.get(id);
    if (!n || n.type !== "regular" || !n.content) return null;
    const start = Number(offset);
    if (start < 0) return null;
    if (start >= n.content.length) {
      return { data: new Uint8Array(0), eof: true };
    }
    const end = Math.min(start + count, n.content.length);
    const data = n.content.subarray(start, end).slice();
    return { data, eof: end >= n.content.length };
  }

  async readdir(
    dirId: FileId,
    cookie: bigint,
    verifier: CookieVerifier,
    count: number,
  ): Promise<ReadDirResult | null> {
    const dir = this.#nodes.get(dirId);
    if (!dir || dir.type !== "directory" || !dir.children) return null;

    const currentVerf = this.#cookieVerifier(dir);
    // Cookie 0 with all-zero verifier always restarts (RFC). Otherwise the
    // verifier must match the current directory generation; if not, the
    // cursor is stale and the client must restart.
    if (!isZero(verifier) || cookie !== 0n) {
      if (!equalBytes(verifier, currentVerf)) {
        throw new NfsBadCookieError();
      }
    }

    // "." resolves to the directory itself; ".." resolves to its parent
    // (root is its own parent). We emit them ahead of real children so
    // `ls -a` and path-traversal clients see RFC-1813 shaped listings.
    const parentId = dir.parentId ?? this.#rootId;
    const pseudo: DirEntry[] = [
      { fileId: dirId, name: ".", cookie: 1n },
      { fileId: parentId, name: "..", cookie: 2n },
    ];
    const sorted = Array.from(dir.children.entries()).sort((a, b) =>
      a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0,
    );
    const real: DirEntry[] = sorted.map(([name, id], i) => ({
      fileId: id,
      name,
      // Real entries start at cookie 3 so "." and ".." keep stable 1/2.
      cookie: BigInt(i + 3),
    }));
    const entries: DirEntry[] = [...pseudo, ...real];

    // Advance past cookie. Cookie N means "resume after entry at index N-1";
    // entries[N] is the first one to return.
    let startIndex = 0;
    if (cookie > 0n) startIndex = Number(cookie);
    const slice = entries.slice(startIndex, startIndex + count);
    // Populate per-entry attrs (lets the handler skip a getattr call).
    for (const e of slice) {
      const n = this.#nodes.get(e.fileId);
      if (n) e.attrs = this.#fattr(n);
    }

    return {
      entries: slice,
      eof: startIndex + slice.length >= entries.length,
      cookieVerifier: currentVerf,
    };
  }

  async readlink(id: FileId): Promise<string | null> {
    const n = this.#nodes.get(id);
    if (!n || n.type !== "symlink" || n.linkTarget === null) return null;
    return n.linkTarget;
  }

  async write(
    id: FileId,
    offset: bigint,
    data: Uint8Array,
    stable: WriteStability,
  ): Promise<WriteResult | null> {
    const n = this.#nodes.get(id);
    if (!n || n.type !== "regular") return null;

    const start = Number(offset);
    const existing = n.content ?? new Uint8Array(0);
    const end = start + data.length;
    const grown = end > existing.length ? new Uint8Array(end) : existing.slice();
    if (end > existing.length) {
      grown.set(existing);
    }
    grown.set(data, start);
    n.content = grown;
    n.mtime = nowNfsTime();
    n.ctime = this.#advanceCtime();
    this.#emit({ type: "modified", fileId: id });

    // Honour the client's requested stability. For an in-memory backing store
    // everything is equally (non-)durable; echoing the request back keeps the
    // wire reply faithful rather than silently promoting DATA_SYNC→FILE_SYNC.
    return {
      count: data.length,
      committed: stable,
      verifier: this.writeVerifier,
    };
  }

  async commit(id: FileId, _offset: bigint, _count: number): Promise<WriteVerifier | null> {
    const n = this.#nodes.get(id);
    if (!n || n.type !== "regular") return null;
    return this.writeVerifier;
  }

  async create(
    dirId: FileId,
    name: string,
    spec: CreateMode,
  ): Promise<{ id: FileId; attrs: FileAttributes } | null> {
    const dir = this.#nodes.get(dirId);
    if (!dir || dir.type !== "directory" || !dir.children) return null;

    const existing = dir.children.get(name);

    if (spec.mode === "guarded" && existing !== undefined) {
      throw nfsExistError();
    }

    if (spec.mode === "exclusive") {
      if (existing !== undefined) {
        const verfHex = bytesToHex(spec.verifier);
        const cached = dir.excVerifiers!.get(`${name}|${verfHex}`);
        if (cached === existing) {
          // Idempotent retry
          const node = this.#nodes.get(existing);
          if (node) return { id: existing, attrs: this.#fattr(node) };
        }
        throw nfsExistError();
      }
    }

    if (spec.mode === "unchecked" && existing !== undefined) {
      const node = this.#nodes.get(existing);
      if (node) {
        // Apply attrs, do not change content.
        await this.setattr(existing, spec.attrs);
        return { id: existing, attrs: this.#fattr(node) };
      }
    }

    const id = this.#nextId++;
    const now = nowNfsTime();
    const newNode: MemNode = {
      id,
      type: "regular",
      parentId: dirId,
      mode: spec.mode === "exclusive" ? 0o644 : (spec.attrs.mode ?? 0o644),
      uid: this.#defaultUid,
      gid: this.#defaultGid,
      atime: now,
      mtime: now,
      ctime: this.#advanceCtime(),
      content: new Uint8Array(0),
      linkTarget: null,
      children: null,
      excVerifiers: null,
      changeCounter: 0,
    };
    if (spec.mode !== "exclusive") {
      if (spec.attrs.uid !== undefined) newNode.uid = spec.attrs.uid;
      if (spec.attrs.gid !== undefined) newNode.gid = spec.attrs.gid;
      if (spec.attrs.size !== undefined) {
        newNode.content = new Uint8Array(Number(spec.attrs.size));
      }
    }
    this.#nodes.set(id, newNode);
    dir.children.set(name, id);
    if (spec.mode === "exclusive") {
      dir.excVerifiers!.set(`${name}|${bytesToHex(spec.verifier)}`, id);
    }
    this.#bumpDir(dir);
    this.#emit({ type: "created", fileId: id, parentDirId: dirId, name });
    return { id, attrs: this.#fattr(newNode) };
  }

  async mkdir(
    dirId: FileId,
    name: string,
    attrs: SetAttr,
  ): Promise<{ id: FileId; attrs: FileAttributes } | null> {
    const dir = this.#nodes.get(dirId);
    if (!dir || dir.type !== "directory" || !dir.children) return null;
    if (dir.children.has(name)) throw nfsExistError();

    const id = this.#nextId++;
    const now = nowNfsTime();
    const node: MemNode = {
      id,
      type: "directory",
      parentId: dirId,
      mode: attrs.mode ?? 0o755,
      uid: attrs.uid ?? this.#defaultUid,
      gid: attrs.gid ?? this.#defaultGid,
      atime: now,
      mtime: now,
      ctime: this.#advanceCtime(),
      content: null,
      linkTarget: null,
      children: new Map(),
      excVerifiers: new Map(),
      changeCounter: 0,
    };
    this.#nodes.set(id, node);
    dir.children.set(name, id);
    this.#bumpDir(dir);
    this.#emit({ type: "created", fileId: id, parentDirId: dirId, name });
    return { id, attrs: this.#fattr(node) };
  }

  async symlink(
    dirId: FileId,
    name: string,
    target: string,
    attrs: SetAttr,
  ): Promise<{ id: FileId; attrs: FileAttributes } | null> {
    const dir = this.#nodes.get(dirId);
    if (!dir || dir.type !== "directory" || !dir.children) return null;
    if (dir.children.has(name)) throw nfsExistError();

    const id = this.#nextId++;
    const now = nowNfsTime();
    const node: MemNode = {
      id,
      type: "symlink",
      parentId: dirId,
      mode: attrs.mode ?? 0o777,
      uid: attrs.uid ?? this.#defaultUid,
      gid: attrs.gid ?? this.#defaultGid,
      atime: now,
      mtime: now,
      ctime: this.#advanceCtime(),
      content: null,
      linkTarget: target,
      children: null,
      excVerifiers: null,
      changeCounter: 0,
    };
    this.#nodes.set(id, node);
    dir.children.set(name, id);
    this.#bumpDir(dir);
    this.#emit({ type: "created", fileId: id, parentDirId: dirId, name });
    return { id, attrs: this.#fattr(node) };
  }

  async remove(dirId: FileId, name: string): Promise<boolean> {
    const dir = this.#nodes.get(dirId);
    if (!dir || dir.type !== "directory" || !dir.children) return false;
    const childId = dir.children.get(name);
    if (childId === undefined) return false;
    const child = this.#nodes.get(childId);
    if (!child) return false;
    if (child.type === "directory" && child.children && child.children.size > 0) {
      // RFC: directory removal must surface NFS3ERR_NOTEMPTY when not empty.
      throw new NfsNotEmptyError();
    }
    dir.children.delete(name);
    this.#nodes.delete(childId);
    this.#bumpDir(dir);
    this.#emit({ type: "removed", fileId: childId, parentDirId: dirId, name });
    return true;
  }

  async rename(
    fromDirId: FileId,
    fromName: string,
    toDirId: FileId,
    toName: string,
  ): Promise<boolean> {
    const fromDir = this.#nodes.get(fromDirId);
    const toDir = this.#nodes.get(toDirId);
    if (!fromDir || !toDir || fromDir.type !== "directory" || toDir.type !== "directory") {
      return false;
    }
    if (!fromDir.children || !toDir.children) return false;
    const movingId = fromDir.children.get(fromName);
    if (movingId === undefined) return false;
    const moving = this.#nodes.get(movingId);
    if (!moving) return false;

    const existing = toDir.children.get(toName);
    if (existing !== undefined) {
      // RFC 1813 §3.3.14: "If the directory, from_dir, and the file, from_name,
      // refer to the same object as to_dir and to_name, respectively, then
      // RENAME should return success and not perform any action." Short-circuit
      // before any mutation so we don't delete the very node we're moving.
      if (existing === movingId) return true;
      const existingNode = this.#nodes.get(existing);
      if (existingNode) {
        // RFC 1813: the target must be of compatible type. A directory
        // may only replace an empty directory; a non-directory may only
        // replace a non-directory. Type mismatches are EXIST, non-empty
        // directory replacement is NOTEMPTY.
        if (moving.type === "directory") {
          if (existingNode.type !== "directory") throw nfsExistError();
          if (existingNode.children && existingNode.children.size > 0) {
            throw new NfsNotEmptyError();
          }
        } else {
          if (existingNode.type === "directory") throw nfsExistError();
        }
      }
      this.#nodes.delete(existing);
    }
    fromDir.children.delete(fromName);
    toDir.children.set(toName, movingId);
    moving.parentId = toDirId;
    this.#bumpDir(fromDir);
    if (fromDir !== toDir) this.#bumpDir(toDir);
    moving.ctime = this.#advanceCtime();
    this.#emit({
      type: "renamed",
      fileId: movingId,
      fromDirId,
      fromName,
      parentDirId: toDirId,
      name: toName,
    });
    return true;
  }

  onChange(listener: (event: ChangeEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** Re-roll serverId & writeVerifier (simulates a daemon restart). */
  rotateGeneration(): void {
    Object.assign(this, { serverId: generateServerId() });
    this.writeVerifier = generateWriteVerifier();
  }

  // --- internals ----

  #fattr(n: MemNode): FileAttributes {
    const size =
      n.type === "regular"
        ? BigInt(n.content?.length ?? 0)
        : n.type === "symlink"
          ? BigInt(n.linkTarget?.length ?? 0)
          : 0n;
    return {
      type: n.type,
      mode: n.mode,
      nlink: n.type === "directory" ? 2 : 1,
      uid: n.uid,
      gid: n.gid,
      size,
      used: size,
      fileId: n.id,
      fsid: 0n,
      atime: n.atime,
      mtime: n.mtime,
      ctime: n.ctime,
    };
  }

  #cookieVerifier(dir: MemNode): CookieVerifier {
    // 8-byte big-endian directory generation counter. Stable across restarts
    // for the same provider instance; bumped on every structural change.
    const out = new Uint8Array(8);
    new DataView(out.buffer).setBigUint64(0, BigInt(dir.changeCounter), false);
    return out;
  }

  #advanceCtime(): NfsTime {
    this.#ctimeCounter++;
    return { seconds: Math.floor(Date.now() / 1000), nseconds: this.#ctimeCounter };
  }

  /** Mark a directory as structurally changed: bumps change counter + ctime/mtime. */
  #bumpDir(dir: MemNode): void {
    dir.changeCounter++;
    dir.mtime = nowNfsTime();
    dir.ctime = this.#advanceCtime();
  }

  #emit(event: ChangeEvent): void {
    for (const l of this.#listeners) l(event);
  }

  #seedFile(path: string, data: Uint8Array): void {
    const parts = path.split("/").filter(Boolean);
    let cursor = this.#rootId;
    for (let i = 0; i < parts.length - 1; i++) {
      const name = parts[i]!;
      const dir = this.#nodes.get(cursor);
      if (!dir?.children) return;
      let next = dir.children.get(name);
      if (next === undefined) {
        const id = this.#nextId++;
        const now = nowNfsTime();
        const node: MemNode = {
          id,
          type: "directory",
          parentId: cursor,
          mode: 0o755,
          uid: this.#defaultUid,
          gid: this.#defaultGid,
          atime: now,
          mtime: now,
          ctime: this.#advanceCtime(),
          content: null,
          linkTarget: null,
          children: new Map(),
          excVerifiers: new Map(),
          changeCounter: 0,
        };
        this.#nodes.set(id, node);
        dir.children.set(name, id);
        this.#bumpDir(dir);
        next = id;
      }
      cursor = next;
    }
    const filename = parts[parts.length - 1]!;
    const dir = this.#nodes.get(cursor);
    if (!dir?.children) return;
    const id = this.#nextId++;
    const now = nowNfsTime();
    const node: MemNode = {
      id,
      type: "regular",
      parentId: cursor,
      mode: 0o644,
      uid: this.#defaultUid,
      gid: this.#defaultGid,
      atime: now,
      mtime: now,
      ctime: this.#advanceCtime(),
      content: data,
      linkTarget: null,
      children: null,
      excVerifiers: null,
      changeCounter: 0,
    };
    this.#nodes.set(id, node);
    dir.children.set(filename, id);
    this.#bumpDir(dir);
  }
}

function nowNfsTime(): NfsTime {
  const ms = Date.now();
  return { seconds: Math.floor(ms / 1000), nseconds: (ms % 1000) * 1_000_000 };
}

function sameNfsTime(a: NfsTime, b: NfsTime): boolean {
  return a.seconds === b.seconds && a.nseconds === b.nseconds;
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function isZero(a: Uint8Array): boolean {
  for (let i = 0; i < a.length; i++) if (a[i] !== 0) return false;
  return true;
}

function bytesToHex(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += b.toString(16).padStart(2, "0");
  return s;
}

class NfsExistError extends Error {
  readonly status = 17; // NFS3ERR_EXIST
}
function nfsExistError(): NfsExistError {
  return new NfsExistError("exists");
}

class NfsNotEmptyError extends Error {
  readonly status = 66; // NFS3ERR_NOTEMPTY
}

class NfsBadCookieError extends Error {
  readonly status = 10003; // NFS3ERR_BAD_COOKIE
}
