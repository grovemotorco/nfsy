/**
 * `FileSystemProvider` — backend contract for the NFSv3 server.
 *
 * Designed to be runtime-agnostic (Uint8Array, no node:Buffer) and
 * write-complete (the handler layer is a thin XDR adapter).
 *
 * Diverges from `nfsserve` and `@context-fs/nfs` in four deliberate ways:
 *  1. Full write-op coverage (CREATE all modes, SETATTR with ctime guard, etc.)
 *  2. writeverf / cookieverf are owned by the provider
 *  3. `onChange` for sync-engine integration
 *  4. Uint8Array everywhere
 */

export type FileId = bigint;
export type Cookie = bigint;
export type CookieVerifier = Uint8Array;
export type WriteVerifier = Uint8Array;
export type CreateVerifier = Uint8Array;

export type NodeType = "regular" | "directory" | "symlink";

export interface NfsTime {
  seconds: number;
  nseconds: number;
}

export interface FileAttributes {
  type: NodeType;
  mode: number;
  nlink: number;
  uid: number;
  gid: number;
  size: bigint;
  used: bigint;
  fileId: FileId;
  fsid: bigint;
  atime: NfsTime;
  mtime: NfsTime;
  /**
   * MUST advance on any metadata change so sattrguard3 can detect concurrent
   * mutation. Providers should derive ctime from a logical version counter
   * rather than wall clock when wall-clock collisions are possible.
   */
  ctime: NfsTime;
}

export interface DirEntry {
  fileId: FileId;
  name: string;
  /** Opaque cursor — NOT necessarily the fileId. */
  cookie: Cookie;
  /** Optional, populated for READDIRPLUS. */
  attrs?: FileAttributes;
}

export interface ReadDirResult {
  entries: DirEntry[];
  eof: boolean;
  cookieVerifier: CookieVerifier;
}

export type WriteStability = "unstable" | "data-sync" | "file-sync";

export interface WriteResult {
  count: number;
  committed: WriteStability;
  verifier: WriteVerifier;
}

export type CreateMode =
  | { mode: "unchecked"; attrs: SetAttr }
  | { mode: "guarded"; attrs: SetAttr }
  | { mode: "exclusive"; verifier: CreateVerifier };

export interface SetAttr {
  mode?: number;
  uid?: number;
  gid?: number;
  /** Truncate when present. */
  size?: bigint;
  atime?: NfsTime | "server-time";
  mtime?: NfsTime | "server-time";
}

export interface ChangeEvent {
  type: "created" | "modified" | "removed" | "renamed";
  fileId: FileId;
  parentDirId?: FileId;
  name?: string;
  fromName?: string;
  fromDirId?: FileId;
  /**
   * Authoritative version for this file after the event. Present on modified
   * events the tree adapter emits from either a local mutation or a snapshot
   * diff; absent on structural events that don't carry a version (ephemeral).
   */
  version?: number;
  /**
   * `local` = emitted from a locally-initiated mutation (the caller already
   * updated any derived cache). `remote` = observed from a snapshot diff and
   * must drive cache invalidation unless the version matches one we just
   * committed. Absent on ephemeral-layer events.
   */
  source?: "local" | "remote";
}

export type Capabilities = "read-only" | "read-write";

/**
 * Optional feature flags surfaced in FSINFO. Defaults reflect what the
 * current server actually implements end-to-end:
 *
 *   - symlinks   default `true`   — SYMLINK/READLINK handlers call into
 *                                   provider.symlink/readlink. A provider
 *                                   that returns null for those can still
 *                                   opt out by setting `false`.
 *   - hardlinks  default `false`  — LINK is hardcoded NFS3ERR_NOTSUPP at the
 *                                   handler layer, so advertising FSF3_LINK
 *                                   would be a lie regardless of provider.
 *                                   A future provider+handler that adds
 *                                   hardlink support must opt in explicitly.
 *   - canSetTime default `true`   — SETATTR honours atime/mtime.
 *   - homogeneous default `true`  — single-export server is trivially
 *                                   homogeneous.
 */
export interface FsFeatures {
  /** FSF3_SYMLINK — backend can create and read symlinks. Default `true`. */
  symlinks?: boolean;
  /** FSF3_LINK — backend supports hard links (LINK RPC). Default `false`. */
  hardlinks?: boolean;
  /** FSF3_CANSETTIME — SETATTR can set atime/mtime to a client-supplied value. Default `true`. */
  canSetTime?: boolean;
  /** FSF3_HOMOGENEOUS — all files under the export share the same PATHCONF. Default `true`. */
  homogeneous?: boolean;
}

export interface FileSystemProvider {
  readonly capabilities: Capabilities;
  /** Optional per-backend feature flags. Unset → feature is present. */
  readonly features?: FsFeatures;
  /** 8-byte server identity, embedded in file handles. */
  readonly serverId: Uint8Array;
  /** 8-byte write verifier; MUST change on daemon restart. */
  readonly writeVerifier: WriteVerifier;

  rootId(): FileId;

  /**
   * Resolve `name` within `dirId`.
   *
   * `LOOKUP "."` is handled in the NFS layer, but providers MUST resolve
   * `LOOKUP ".."` to the parent directory, clamping root to `rootId()`.
   */
  lookup(dirId: FileId, name: string): Promise<FileId | null>;
  getattr(id: FileId): Promise<FileAttributes | null>;
  setattr(
    id: FileId,
    attrs: SetAttr,
    /** sattrguard3 — fail with NOT_SYNC on mismatch. */
    guardCtime?: NfsTime,
  ): Promise<FileAttributes | null>;

  read(
    id: FileId,
    offset: bigint,
    count: number,
  ): Promise<{ data: Uint8Array; eof: boolean } | null>;

  readdir(
    dirId: FileId,
    cookie: Cookie,
    verifier: CookieVerifier,
    count: number,
  ): Promise<ReadDirResult | null>;

  readlink(id: FileId): Promise<string | null>;

  write(
    id: FileId,
    offset: bigint,
    data: Uint8Array,
    stable: WriteStability,
  ): Promise<WriteResult | null>;

  /**
   * Flush any unstable writes for `id` in the `[offset, offset+count)` range.
   *
   * Return values, per RFC 1813 + ISSUE-0026 C13:
   *   - 8-byte `WriteVerifier` → NFS3_OK; written verbatim into the reply.
   *     Providers that maintain a write-verifier should return it here.
   *     Providers that have no commit logic ("data is always stable") MUST
   *     still return an 8-byte verifier — typically `ZERO_VERIFIER` — so the
   *     caller sees NFS3_OK rather than a spurious STALE.
   *   - `null` → NFS3ERR_STALE; use ONLY when the handle is unknown to the
   *     backend. Do not use `null` to mean "nothing to commit".
   */
  commit(id: FileId, offset: bigint, count: number): Promise<WriteVerifier | null>;

  create(
    dirId: FileId,
    name: string,
    spec: CreateMode,
  ): Promise<{ id: FileId; attrs: FileAttributes } | null>;

  mkdir(
    dirId: FileId,
    name: string,
    attrs: SetAttr,
  ): Promise<{ id: FileId; attrs: FileAttributes } | null>;

  symlink(
    dirId: FileId,
    name: string,
    target: string,
    attrs: SetAttr,
  ): Promise<{ id: FileId; attrs: FileAttributes } | null>;

  /** Handles both REMOVE and RMDIR. */
  remove(dirId: FileId, name: string): Promise<boolean>;

  rename(fromDirId: FileId, fromName: string, toDirId: FileId, toName: string): Promise<boolean>;

  onChange?(listener: (event: ChangeEvent) => void): () => void;
}
