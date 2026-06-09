/**
 * NfsTestClient — pure-userspace NFS v3 + MOUNT v3 client for tests.
 *
 * Talks to `NfsServer` over TCP using the package's own XDR + RPC primitives.
 * Zero new runtime deps. Ms-fast, deterministic, runs in any environment that
 * can open a localhost socket (no kernel mount required).
 *
 * Surface: one method per procedure. Each method returns a typed record with
 * the fields the wire reply carries. Tests assert on `status` first and then
 * narrow into the optional fields.
 *
 *   const c = await NfsTestClient.connect(addr.host, addr.port)
 *   const mnt = await c.mount('/')
 *   expect(mnt.status).toBe(MNT3_OK)
 *   const lookup = await c.lookup(mnt.fileHandle!, 'a.txt')
 *   expect(lookup.status).toBe(NFS3_OK)
 *   ...
 *   c.close()
 *
 * For tests that need RPC-layer error paths (AUTH_TOOWEAK, GARBAGE_ARGS,
 * PROG_UNAVAIL, PROC_UNAVAIL, PROG_MISMATCH) use {@link NfsTestClient.callRaw}
 * to send a hand-crafted record and inspect the full reply envelope.
 */

import * as net from "node:net";

import {
  MOUNT_PROGRAM,
  MOUNT_VERSION,
  MOUNTPROC3_DUMP,
  MOUNTPROC3_EXPORT,
} from "../../src/mount/types.ts";
import {
  MOUNTPROC3_MNT,
  MOUNTPROC3_NULL,
  MOUNTPROC3_UMNT,
  MOUNTPROC3_UMNTALL,
} from "../../src/mount/types.ts";
import {
  CREATE_EXCLUSIVE,
  CREATE_GUARDED,
  CREATE_UNCHECKED,
  NFS_PROGRAM,
  NFS_VERSION,
  NFSPROC3_ACCESS,
  NFSPROC3_COMMIT,
  NFSPROC3_CREATE,
  NFSPROC3_FSINFO,
  NFSPROC3_FSSTAT,
  NFSPROC3_GETATTR,
  NFSPROC3_LINK,
  NFSPROC3_LOOKUP,
  NFSPROC3_MKDIR,
  NFSPROC3_MKNOD,
  NFSPROC3_NULL,
  NFSPROC3_PATHCONF,
  NFSPROC3_READ,
  NFSPROC3_READDIR,
  NFSPROC3_READDIRPLUS,
  NFSPROC3_READLINK,
  NFSPROC3_REMOVE,
  NFSPROC3_RENAME,
  NFSPROC3_RMDIR,
  NFSPROC3_SETATTR,
  NFSPROC3_SYMLINK,
  NFSPROC3_WRITE,
  STABLE_DATA_SYNC,
  STABLE_FILE_SYNC,
  STABLE_UNSTABLE,
} from "../../src/nfs/types.ts";
import {
  ACCEPT_SUCCESS,
  AUTH_NONE,
  AUTH_SYS,
  MSG_ACCEPTED,
  MSG_REPLY,
  RPC_VERSION,
} from "../../src/rpc/types.ts";
import { RecordAssembler, frameRecord } from "../../src/rpc/wire.ts";
import { XdrReader } from "../../src/xdr/reader.ts";
import { XdrWriter } from "../../src/xdr/writer.ts";

// -----------------------------------------------------------------------------
// Public types
// -----------------------------------------------------------------------------

export interface NfsTime {
  seconds: number;
  nseconds: number;
}

export interface Fattr3 {
  type: number;
  mode: number;
  nlink: number;
  uid: number;
  gid: number;
  size: bigint;
  used: bigint;
  rdev1: number;
  rdev2: number;
  fsid: bigint;
  fileId: bigint;
  atime: NfsTime;
  mtime: NfsTime;
  ctime: NfsTime;
}

export interface WccAttr {
  size: bigint;
  mtime: NfsTime;
  ctime: NfsTime;
}

export interface WccData {
  pre: WccAttr | null;
  post: Fattr3 | null;
}

export interface DirEntry3 {
  fileId: bigint;
  name: string;
  cookie: bigint;
}

export interface DirEntryPlus3 extends DirEntry3 {
  attrs: Fattr3 | null;
  fileHandle: Uint8Array | null;
}

export interface OpaqueAuth {
  flavor: number;
  body: Uint8Array;
}

export type WriteStability3 =
  | typeof STABLE_UNSTABLE
  | typeof STABLE_DATA_SYNC
  | typeof STABLE_FILE_SYNC;

export interface SetAttr3 {
  mode?: number;
  uid?: number;
  gid?: number;
  size?: bigint;
  /** atime: 'dont-change' (default), 'server-time', or a specific time. */
  atime?: "server-time" | NfsTime;
  /** mtime: 'dont-change' (default), 'server-time', or a specific time. */
  mtime?: "server-time" | NfsTime;
}

export type CreateModeArg =
  | { mode: "unchecked"; attrs?: SetAttr3 }
  | { mode: "guarded"; attrs?: SetAttr3 }
  | { mode: "exclusive"; verifier: Uint8Array };

// -----------------------------------------------------------------------------
// Reply types
// -----------------------------------------------------------------------------

export interface RawReply {
  /** Full reply record bytes (post-fragment-header). */
  bytes: Uint8Array;
  xid: number;
  /** MSG_ACCEPTED or MSG_DENIED. */
  replyStatus: number;
  /** ACCEPT_* (when accepted) or REJECT_* (when denied). */
  acceptStatus: number;
  /** Reader positioned just past the accept_status / reject body discriminator. */
  body: XdrReader;
}

export interface MountNullReply {
  status: "ok" | "rpc-error";
  acceptStatus: number;
}

export interface MountReply {
  status: number;
  fileHandle?: Uint8Array;
  authFlavors?: number[];
}

export interface MountListReply {
  status: "ok";
  acceptStatus: number;
}

export interface ExportListReply {
  status: "ok";
  exports: Array<{ dir: string; groups: string[] }>;
}

export interface DumpReply {
  status: "ok";
  mounts: Array<{ hostname: string; directory: string }>;
}

export interface NfsNullReply {
  acceptStatus: number;
}

export interface GetattrReply {
  status: number;
  attrs?: Fattr3;
}

export interface SetattrReply {
  status: number;
  wcc: WccData;
}

export interface LookupReply {
  status: number;
  fileHandle?: Uint8Array;
  fileAttrs: Fattr3 | null;
  dirAttrs: Fattr3 | null;
}

export interface AccessReply {
  status: number;
  attrs: Fattr3 | null;
  granted?: number;
}

export interface ReadlinkReply {
  status: number;
  attrs: Fattr3 | null;
  target?: string;
}

export interface ReadReply {
  status: number;
  attrs: Fattr3 | null;
  count?: number;
  eof?: boolean;
  data?: Uint8Array;
}

export interface WriteReply {
  status: number;
  wcc: WccData;
  count?: number;
  committed?: number;
  verifier?: Uint8Array;
}

export interface CreateReply {
  status: number;
  fileHandle: Uint8Array | null;
  attrs: Fattr3 | null;
  wcc: WccData;
}

export interface RemoveReply {
  status: number;
  wcc: WccData;
}

export interface RenameReply {
  status: number;
  fromWcc: WccData;
  toWcc: WccData;
}

export interface LinkReply {
  status: number;
  fileAttrs: Fattr3 | null;
  linkdirWcc: WccData;
}

export interface ReaddirReply {
  status: number;
  dirAttrs: Fattr3 | null;
  cookieVerifier?: Uint8Array;
  entries?: DirEntry3[];
  eof?: boolean;
}

export interface ReaddirPlusReply {
  status: number;
  dirAttrs: Fattr3 | null;
  cookieVerifier?: Uint8Array;
  entries?: DirEntryPlus3[];
  eof?: boolean;
}

export interface FsstatReply {
  status: number;
  attrs: Fattr3 | null;
  tbytes?: bigint;
  fbytes?: bigint;
  abytes?: bigint;
  tfiles?: bigint;
  ffiles?: bigint;
  afiles?: bigint;
  invarsec?: number;
}

export interface FsinfoReply {
  status: number;
  attrs: Fattr3 | null;
  rtmax?: number;
  rtpref?: number;
  rtmult?: number;
  wtmax?: number;
  wtpref?: number;
  wtmult?: number;
  dtpref?: number;
  maxFileSize?: bigint;
  timeDelta?: NfsTime;
  properties?: number;
}

export interface PathconfReply {
  status: number;
  attrs: Fattr3 | null;
  linkmax?: number;
  nameMax?: number;
  noTrunc?: boolean;
  chownRestricted?: boolean;
  caseInsensitive?: boolean;
  casePreserving?: boolean;
}

export interface CommitReply {
  status: number;
  wcc: WccData;
  verifier?: Uint8Array;
}

// -----------------------------------------------------------------------------
// Client
// -----------------------------------------------------------------------------

export interface NfsTestClientOptions {
  /** Default credentials carried on every call. Defaults to AUTH_SYS uid=0/gid=0. */
  credentials?: OpaqueAuth;
  /** Default verifier carried on every call. Defaults to AUTH_NONE/empty. */
  verifier?: OpaqueAuth;
}

export interface CallOptions {
  credentials?: OpaqueAuth;
  verifier?: OpaqueAuth;
}

const DEFAULT_AUTH_SYS_BODY = (() => {
  const w = new XdrWriter();
  w.writeUint32(0); // stamp
  w.writeString("nfs-test-client");
  w.writeUint32(0); // uid
  w.writeUint32(0); // gid
  w.writeUint32Array([]); // gids
  return w.toBytes();
})();

const DEFAULT_CREDENTIALS: OpaqueAuth = { flavor: AUTH_SYS, body: DEFAULT_AUTH_SYS_BODY };
const DEFAULT_VERIFIER: OpaqueAuth = { flavor: AUTH_NONE, body: new Uint8Array(0) };

/** Build an AUTH_SYS body with the supplied identity. */
export function buildAuthSys(
  opts: {
    stamp?: number;
    machineName?: string;
    uid?: number;
    gid?: number;
    gids?: number[];
  } = {},
): Uint8Array {
  const w = new XdrWriter();
  w.writeUint32(opts.stamp ?? 0);
  w.writeString(opts.machineName ?? "nfs-test-client");
  w.writeUint32(opts.uid ?? 0);
  w.writeUint32(opts.gid ?? 0);
  w.writeUint32Array(opts.gids ?? []);
  return w.toBytes();
}

export class NfsTestClient {
  readonly #socket: net.Socket;
  readonly #assembler = new RecordAssembler();
  readonly #pending = new Map<number, (record: Uint8Array) => void>();
  readonly #defaultCredentials: OpaqueAuth;
  readonly #defaultVerifier: OpaqueAuth;
  #closed = false;
  #nextXid = 1;

  private constructor(socket: net.Socket, options: NfsTestClientOptions) {
    this.#socket = socket;
    this.#defaultCredentials = options.credentials ?? DEFAULT_CREDENTIALS;
    this.#defaultVerifier = options.verifier ?? DEFAULT_VERIFIER;

    socket.on("data", (chunk: Buffer) => {
      const records = this.#assembler.feed(new Uint8Array(chunk));
      for (const record of records) this.#dispatchReply(record);
    });
    socket.on("close", () => {
      this.#closed = true;
      const err = new Error("NfsTestClient: socket closed");
      for (const [, resolve] of this.#pending) {
        // Surface a synthetic empty record so the per-call awaiter rejects via
        // its own bounds-checking instead of hanging.
        try {
          resolve(new Uint8Array(0));
        } catch {
          // ignore
        }
      }
      this.#pending.clear();
      // Suppress unhandled-rejection by storing on the closed socket; the next
      // call() will throw via the closed flag check.
      void err;
    });
    // Ignore socket errors; the per-call awaiter surfaces them via the close
    // handler above.
    socket.on("error", () => {});
  }

  static async connect(
    host: string,
    port: number,
    options: NfsTestClientOptions = {},
  ): Promise<NfsTestClient> {
    const socket = await new Promise<net.Socket>((resolve, reject) => {
      const sock = net.createConnection({ host, port });
      const onError = (err: Error): void => {
        sock.removeListener("connect", onConnect);
        reject(err);
      };
      const onConnect = (): void => {
        sock.removeListener("error", onError);
        resolve(sock);
      };
      sock.once("error", onError);
      sock.once("connect", onConnect);
    });
    socket.setNoDelay(true);
    return new NfsTestClient(socket, options);
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#socket.end();
    this.#socket.destroy();
  }

  // -------------------------------------------------------------------------
  // Raw call surface (escape hatch for malformed bodies / unknown procedures)
  // -------------------------------------------------------------------------

  /** Send a single RPC CALL with a custom body builder; returns the parsed reply envelope. */
  async callRaw(opts: {
    program: number;
    version: number;
    procedure: number;
    credentials?: OpaqueAuth;
    verifier?: OpaqueAuth;
    body?: (w: XdrWriter) => void;
    /** Override the auto-generated xid (used for DRC tests). */
    xid?: number;
  }): Promise<RawReply> {
    const xid = opts.xid ?? this.#allocateXid();
    const credentials = opts.credentials ?? this.#defaultCredentials;
    const verifier = opts.verifier ?? this.#defaultVerifier;

    const w = new XdrWriter();
    w.writeUint32(xid);
    w.writeUint32(0); // CALL
    w.writeUint32(RPC_VERSION);
    w.writeUint32(opts.program);
    w.writeUint32(opts.version);
    w.writeUint32(opts.procedure);
    w.writeUint32(credentials.flavor);
    w.writeVarOpaque(credentials.body);
    w.writeUint32(verifier.flavor);
    w.writeVarOpaque(verifier.body);
    opts.body?.(w);

    const record = await this.#sendAndAwait(xid, w.toBytes());
    return this.#parseRawReply(record);
  }

  /** Send a fully pre-built record. The xid must match `expectXid`. */
  async sendPreBuilt(record: Uint8Array, expectXid: number): Promise<RawReply> {
    const reply = await this.#sendAndAwait(expectXid, record);
    return this.#parseRawReply(reply);
  }

  /** Allocate a unique xid without sending anything (useful for DRC tests). */
  allocateXid(): number {
    return this.#allocateXid();
  }

  #allocateXid(): number {
    const xid = this.#nextXid;
    this.#nextXid = (this.#nextXid + 1) >>> 0;
    if (this.#nextXid === 0) this.#nextXid = 1;
    return xid;
  }

  #sendAndAwait(xid: number, body: Uint8Array): Promise<Uint8Array> {
    if (this.#closed) {
      return Promise.reject(new Error("NfsTestClient: socket already closed"));
    }
    if (this.#pending.has(xid)) {
      return Promise.reject(
        new Error(`NfsTestClient: duplicate xid ${xid} (still awaiting reply)`),
      );
    }
    return new Promise<Uint8Array>((resolve, reject) => {
      const timer: NodeJS.Timeout = setTimeout(() => {
        this.#pending.delete(xid);
        reject(new Error(`NfsTestClient: timeout awaiting xid ${xid}`));
      }, 5_000);
      timer.unref();
      this.#pending.set(xid, (record) => {
        clearTimeout(timer);
        if (record.length === 0) {
          reject(new Error("NfsTestClient: socket closed before reply"));
          return;
        }
        resolve(record);
      });
      this.#socket.write(frameRecord(body), (err) => {
        if (err) {
          this.#pending.delete(xid);
          clearTimeout(timer);
          reject(err);
        }
      });
    });
  }

  #dispatchReply(record: Uint8Array): void {
    if (record.length < 4) return;
    const xid = new DataView(record.buffer, record.byteOffset, 4).getUint32(0, false);
    const resolve = this.#pending.get(xid);
    if (!resolve) return; // unmatched / late reply — drop it
    this.#pending.delete(xid);
    resolve(record);
  }

  #parseRawReply(record: Uint8Array): RawReply {
    const r = new XdrReader(record);
    const xid = r.readUint32();
    const msgType = r.readUint32();
    if (msgType !== MSG_REPLY) {
      throw new Error(`NfsTestClient: expected MSG_REPLY (1), got ${msgType}`);
    }
    const replyStatus = r.readUint32();
    let acceptStatus = -1;
    if (replyStatus === MSG_ACCEPTED) {
      // verifier
      r.readUint32(); // flavor
      r.readVarOpaque(400); // body
      acceptStatus = r.readUint32();
    } else {
      // MSG_DENIED — discriminator is reject_stat (0=RPC_MISMATCH, 1=AUTH_ERROR).
      acceptStatus = r.readUint32();
    }
    return { bytes: record, xid, replyStatus, acceptStatus, body: r };
  }

  // -------------------------------------------------------------------------
  // MOUNT v3 procedures (RFC 1813 Appendix I §5.2)
  // -------------------------------------------------------------------------

  /** MOUNTPROC3_NULL — returns acceptStatus only. */
  async mountNull(opts: CallOptions = {}): Promise<MountNullReply> {
    const reply = await this.callRaw({
      program: MOUNT_PROGRAM,
      version: MOUNT_VERSION,
      procedure: MOUNTPROC3_NULL,
      credentials: opts.credentials,
      verifier: opts.verifier,
    });
    return {
      status: reply.acceptStatus === ACCEPT_SUCCESS ? "ok" : "rpc-error",
      acceptStatus: reply.acceptStatus,
    };
  }

  /** MOUNTPROC3_MNT — mount the named export, returns root fhandle3 on success. */
  async mount(path: string, opts: CallOptions = {}): Promise<MountReply> {
    const reply = await this.callRaw({
      program: MOUNT_PROGRAM,
      version: MOUNT_VERSION,
      procedure: MOUNTPROC3_MNT,
      credentials: opts.credentials,
      verifier: opts.verifier,
      body: (w) => w.writeString(path),
    });
    if (reply.acceptStatus !== ACCEPT_SUCCESS) {
      throw rpcEnvelopeError("MOUNTPROC3_MNT", reply);
    }
    const status = reply.body.readUint32();
    if (status !== 0) return { status };
    const fileHandle = reply.body.readVarOpaque(64);
    const authFlavors = reply.body.readUint32Array();
    return { status, fileHandle, authFlavors };
  }

  /** MOUNTPROC3_UMNT — server is a no-op; success body is empty. */
  async umount(path: string, opts: CallOptions = {}): Promise<MountListReply> {
    const reply = await this.callRaw({
      program: MOUNT_PROGRAM,
      version: MOUNT_VERSION,
      procedure: MOUNTPROC3_UMNT,
      credentials: opts.credentials,
      verifier: opts.verifier,
      body: (w) => w.writeString(path),
    });
    if (reply.acceptStatus !== ACCEPT_SUCCESS) {
      throw rpcEnvelopeError("MOUNTPROC3_UMNT", reply);
    }
    return { status: "ok", acceptStatus: reply.acceptStatus };
  }

  /** MOUNTPROC3_UMNTALL — server is a no-op; success body is empty. */
  async umountAll(opts: CallOptions = {}): Promise<MountListReply> {
    const reply = await this.callRaw({
      program: MOUNT_PROGRAM,
      version: MOUNT_VERSION,
      procedure: MOUNTPROC3_UMNTALL,
      credentials: opts.credentials,
      verifier: opts.verifier,
    });
    if (reply.acceptStatus !== ACCEPT_SUCCESS) {
      throw rpcEnvelopeError("MOUNTPROC3_UMNTALL", reply);
    }
    return { status: "ok", acceptStatus: reply.acceptStatus };
  }

  /** MOUNTPROC3_DUMP — list of currently-mounted clients (linked list of mountbody). */
  async dump(opts: CallOptions = {}): Promise<DumpReply> {
    const reply = await this.callRaw({
      program: MOUNT_PROGRAM,
      version: MOUNT_VERSION,
      procedure: MOUNTPROC3_DUMP,
      credentials: opts.credentials,
      verifier: opts.verifier,
    });
    if (reply.acceptStatus !== ACCEPT_SUCCESS) {
      throw rpcEnvelopeError("MOUNTPROC3_DUMP", reply);
    }
    const mounts: Array<{ hostname: string; directory: string }> = [];
    while (reply.body.readBool()) {
      const hostname = reply.body.readString(255);
      const directory = reply.body.readString(1024);
      mounts.push({ hostname, directory });
    }
    return { status: "ok", mounts };
  }

  /** MOUNTPROC3_EXPORT — list of exported filesystems (linked list of exportnode3). */
  async exportList(opts: CallOptions = {}): Promise<ExportListReply> {
    const reply = await this.callRaw({
      program: MOUNT_PROGRAM,
      version: MOUNT_VERSION,
      procedure: MOUNTPROC3_EXPORT,
      credentials: opts.credentials,
      verifier: opts.verifier,
    });
    if (reply.acceptStatus !== ACCEPT_SUCCESS) {
      throw rpcEnvelopeError("MOUNTPROC3_EXPORT", reply);
    }
    const exports: Array<{ dir: string; groups: string[] }> = [];
    while (reply.body.readBool()) {
      const dir = reply.body.readString(1024);
      const groups: string[] = [];
      while (reply.body.readBool()) {
        groups.push(reply.body.readString(255));
      }
      exports.push({ dir, groups });
    }
    return { status: "ok", exports };
  }

  // -------------------------------------------------------------------------
  // NFS v3 procedures (RFC 1813 §3.3)
  // -------------------------------------------------------------------------

  /** NFSPROC3_NULL — returns acceptStatus only. */
  async nfsNull(opts: CallOptions = {}): Promise<NfsNullReply> {
    const reply = await this.callRaw({
      program: NFS_PROGRAM,
      version: NFS_VERSION,
      procedure: NFSPROC3_NULL,
      credentials: opts.credentials,
      verifier: opts.verifier,
    });
    return { acceptStatus: reply.acceptStatus };
  }

  /** NFSPROC3_GETATTR — returns full fattr3 on success. */
  async getattr(fh: Uint8Array, opts: CallOptions = {}): Promise<GetattrReply> {
    const reply = await this.#nfsCall(NFSPROC3_GETATTR, opts, (w) => w.writeVarOpaque(fh));
    const status = reply.body.readUint32();
    if (status !== 0) return { status };
    return { status, attrs: readFattr3(reply.body) };
  }

  /** NFSPROC3_SETATTR — applies sattr; optionally guards on ctime. */
  async setattr(
    fh: Uint8Array,
    sattr: SetAttr3,
    guardCtime?: NfsTime,
    opts: CallOptions = {},
  ): Promise<SetattrReply> {
    const reply = await this.#nfsCall(NFSPROC3_SETATTR, opts, (w) => {
      w.writeVarOpaque(fh);
      writeSattr3(w, sattr);
      if (guardCtime) {
        w.writeBool(true);
        w.writeUint32(guardCtime.seconds);
        w.writeUint32(guardCtime.nseconds);
      } else {
        w.writeBool(false);
      }
    });
    const status = reply.body.readUint32();
    return { status, wcc: readWccData(reply.body) };
  }

  /** NFSPROC3_LOOKUP — resolves `name` within `dirFh`. */
  async lookup(dirFh: Uint8Array, name: string, opts: CallOptions = {}): Promise<LookupReply> {
    const reply = await this.#nfsCall(NFSPROC3_LOOKUP, opts, (w) => {
      w.writeVarOpaque(dirFh);
      w.writeString(name);
    });
    const status = reply.body.readUint32();
    if (status !== 0) {
      const dirAttrs = readPostOpAttr(reply.body);
      return { status, fileAttrs: null, dirAttrs };
    }
    const fileHandle = reply.body.readVarOpaque(64);
    const fileAttrs = readPostOpAttr(reply.body);
    const dirAttrs = readPostOpAttr(reply.body);
    return { status, fileHandle, fileAttrs, dirAttrs };
  }

  /** NFSPROC3_ACCESS — query permission bits. */
  async access(fh: Uint8Array, mask: number, opts: CallOptions = {}): Promise<AccessReply> {
    const reply = await this.#nfsCall(NFSPROC3_ACCESS, opts, (w) => {
      w.writeVarOpaque(fh);
      w.writeUint32(mask);
    });
    const status = reply.body.readUint32();
    if (status !== 0) {
      const attrs = readPostOpAttr(reply.body);
      return { status, attrs };
    }
    const attrs = readPostOpAttr(reply.body);
    const granted = reply.body.readUint32();
    return { status, attrs, granted };
  }

  /** NFSPROC3_READLINK — returns the symlink target text. */
  async readlink(fh: Uint8Array, opts: CallOptions = {}): Promise<ReadlinkReply> {
    const reply = await this.#nfsCall(NFSPROC3_READLINK, opts, (w) => w.writeVarOpaque(fh));
    const status = reply.body.readUint32();
    const attrs = readPostOpAttr(reply.body);
    if (status !== 0) return { status, attrs };
    const target = reply.body.readString();
    return { status, attrs, target };
  }

  /** NFSPROC3_READ — read up to `count` bytes at `offset`. */
  async read(
    fh: Uint8Array,
    offset: bigint,
    count: number,
    opts: CallOptions = {},
  ): Promise<ReadReply> {
    const reply = await this.#nfsCall(NFSPROC3_READ, opts, (w) => {
      w.writeVarOpaque(fh);
      w.writeUint64(offset);
      w.writeUint32(count);
    });
    const status = reply.body.readUint32();
    const attrs = readPostOpAttr(reply.body);
    if (status !== 0) return { status, attrs };
    const replyCount = reply.body.readUint32();
    const eof = reply.body.readBool();
    const data = reply.body.readVarOpaque(1024 * 1024);
    return { status, attrs, count: replyCount, eof, data };
  }

  /** NFSPROC3_WRITE — write `data` at `offset` with the requested stability. */
  async write(
    fh: Uint8Array,
    offset: bigint,
    data: Uint8Array,
    stable: WriteStability3,
    opts: CallOptions = {},
  ): Promise<WriteReply> {
    const reply = await this.#nfsCall(NFSPROC3_WRITE, opts, (w) => {
      w.writeVarOpaque(fh);
      w.writeUint64(offset);
      w.writeUint32(data.length);
      w.writeUint32(stable);
      w.writeVarOpaque(data);
    });
    const status = reply.body.readUint32();
    const wcc = readWccData(reply.body);
    if (status !== 0) return { status, wcc };
    const count = reply.body.readUint32();
    const committed = reply.body.readUint32();
    const verifier = reply.body.readFixedOpaque(8);
    return { status, wcc, count, committed, verifier };
  }

  /** NFSPROC3_CREATE — create a regular file. */
  async create(
    dirFh: Uint8Array,
    name: string,
    spec: CreateModeArg,
    opts: CallOptions = {},
  ): Promise<CreateReply> {
    const reply = await this.#nfsCall(NFSPROC3_CREATE, opts, (w) => {
      w.writeVarOpaque(dirFh);
      w.writeString(name);
      switch (spec.mode) {
        case "unchecked":
          w.writeUint32(CREATE_UNCHECKED);
          writeSattr3(w, spec.attrs ?? {});
          break;
        case "guarded":
          w.writeUint32(CREATE_GUARDED);
          writeSattr3(w, spec.attrs ?? {});
          break;
        case "exclusive": {
          w.writeUint32(CREATE_EXCLUSIVE);
          if (spec.verifier.length !== 8) {
            throw new Error("exclusive create verifier must be 8 bytes");
          }
          w.writeFixedOpaque(spec.verifier);
          break;
        }
      }
    });
    const status = reply.body.readUint32();
    if (status !== 0) {
      return { status, fileHandle: null, attrs: null, wcc: readWccData(reply.body) };
    }
    const fileHandle = readPostOpFh(reply.body);
    const attrs = readPostOpAttr(reply.body);
    const wcc = readWccData(reply.body);
    return { status, fileHandle, attrs, wcc };
  }

  /** NFSPROC3_MKDIR — create a directory. */
  async mkdir(
    dirFh: Uint8Array,
    name: string,
    attrs: SetAttr3 = {},
    opts: CallOptions = {},
  ): Promise<CreateReply> {
    const reply = await this.#nfsCall(NFSPROC3_MKDIR, opts, (w) => {
      w.writeVarOpaque(dirFh);
      w.writeString(name);
      writeSattr3(w, attrs);
    });
    const status = reply.body.readUint32();
    if (status !== 0) {
      return { status, fileHandle: null, attrs: null, wcc: readWccData(reply.body) };
    }
    const fileHandle = readPostOpFh(reply.body);
    const childAttrs = readPostOpAttr(reply.body);
    const wcc = readWccData(reply.body);
    return { status, fileHandle, attrs: childAttrs, wcc };
  }

  /** NFSPROC3_SYMLINK — create a symlink with the given target text. */
  async symlink(
    dirFh: Uint8Array,
    name: string,
    target: string,
    attrs: SetAttr3 = {},
    opts: CallOptions = {},
  ): Promise<CreateReply> {
    const reply = await this.#nfsCall(NFSPROC3_SYMLINK, opts, (w) => {
      w.writeVarOpaque(dirFh);
      w.writeString(name);
      writeSattr3(w, attrs);
      w.writeString(target);
    });
    const status = reply.body.readUint32();
    if (status !== 0) {
      return { status, fileHandle: null, attrs: null, wcc: readWccData(reply.body) };
    }
    const fileHandle = readPostOpFh(reply.body);
    const linkAttrs = readPostOpAttr(reply.body);
    const wcc = readWccData(reply.body);
    return { status, fileHandle, attrs: linkAttrs, wcc };
  }

  /** NFSPROC3_MKNOD — server returns NFS3ERR_NOTSUPP; body is just wcc_data. */
  async mknod(
    dirFh: Uint8Array,
    name: string,
    /** Encoded mknoddata3 body. Tests pass arbitrary bytes — server is NOTSUPP. */
    type: number,
    opts: CallOptions = {},
  ): Promise<{ status: number; wcc: WccData }> {
    const reply = await this.#nfsCall(NFSPROC3_MKNOD, opts, (w) => {
      w.writeVarOpaque(dirFh);
      w.writeString(name);
      w.writeUint32(type);
      // Body for type=NF3SOCK / NF3FIFO is empty; for NF3CHR / NF3BLK it's
      // sattr+specdata; for safety just pad zero — server NOTSUPPs anyway.
      w.writeBool(false); // sattr.mode follows = false
      w.writeBool(false); // sattr.uid follows = false
      w.writeBool(false); // sattr.gid follows = false
      w.writeBool(false); // sattr.size follows = false
      w.writeUint32(0); // atime DONT_CHANGE
      w.writeUint32(0); // mtime DONT_CHANGE
    });
    const status = reply.body.readUint32();
    return { status, wcc: readWccData(reply.body) };
  }

  /** NFSPROC3_REMOVE — remove a non-directory entry. */
  async remove(dirFh: Uint8Array, name: string, opts: CallOptions = {}): Promise<RemoveReply> {
    const reply = await this.#nfsCall(NFSPROC3_REMOVE, opts, (w) => {
      w.writeVarOpaque(dirFh);
      w.writeString(name);
    });
    const status = reply.body.readUint32();
    return { status, wcc: readWccData(reply.body) };
  }

  /** NFSPROC3_RMDIR — remove a directory entry. */
  async rmdir(dirFh: Uint8Array, name: string, opts: CallOptions = {}): Promise<RemoveReply> {
    const reply = await this.#nfsCall(NFSPROC3_RMDIR, opts, (w) => {
      w.writeVarOpaque(dirFh);
      w.writeString(name);
    });
    const status = reply.body.readUint32();
    return { status, wcc: readWccData(reply.body) };
  }

  /** NFSPROC3_RENAME — rename / move an entry. */
  async rename(
    fromDirFh: Uint8Array,
    fromName: string,
    toDirFh: Uint8Array,
    toName: string,
    opts: CallOptions = {},
  ): Promise<RenameReply> {
    const reply = await this.#nfsCall(NFSPROC3_RENAME, opts, (w) => {
      w.writeVarOpaque(fromDirFh);
      w.writeString(fromName);
      w.writeVarOpaque(toDirFh);
      w.writeString(toName);
    });
    const status = reply.body.readUint32();
    const fromWcc = readWccData(reply.body);
    const toWcc = readWccData(reply.body);
    return { status, fromWcc, toWcc };
  }

  /** NFSPROC3_LINK — server returns NFS3ERR_NOTSUPP. Body shape: post_op_attr + wcc_data. */
  async link(
    fileFh: Uint8Array,
    dirFh: Uint8Array,
    name: string,
    opts: CallOptions = {},
  ): Promise<LinkReply> {
    const reply = await this.#nfsCall(NFSPROC3_LINK, opts, (w) => {
      w.writeVarOpaque(fileFh);
      w.writeVarOpaque(dirFh);
      w.writeString(name);
    });
    const status = reply.body.readUint32();
    const fileAttrs = readPostOpAttr(reply.body);
    const linkdirWcc = readWccData(reply.body);
    return { status, fileAttrs, linkdirWcc };
  }

  /** NFSPROC3_READDIR — fixed-budget directory read; returns plain entries. */
  async readdir(
    dirFh: Uint8Array,
    cookie: bigint,
    cookieVerifier: Uint8Array,
    count: number,
    opts: CallOptions = {},
  ): Promise<ReaddirReply> {
    if (cookieVerifier.length !== 8) {
      throw new Error("cookieVerifier must be 8 bytes");
    }
    const reply = await this.#nfsCall(NFSPROC3_READDIR, opts, (w) => {
      w.writeVarOpaque(dirFh);
      w.writeUint64(cookie);
      w.writeFixedOpaque(cookieVerifier);
      w.writeUint32(count);
    });
    const status = reply.body.readUint32();
    const dirAttrs = readPostOpAttr(reply.body);
    if (status !== 0) return { status, dirAttrs };
    const verifier = reply.body.readFixedOpaque(8);
    const entries: DirEntry3[] = [];
    while (reply.body.readBool()) {
      const fileId = reply.body.readUint64();
      const name = reply.body.readString(256);
      const cookieValue = reply.body.readUint64();
      entries.push({ fileId, name, cookie: cookieValue });
    }
    const eof = reply.body.readBool();
    return { status, dirAttrs, cookieVerifier: verifier, entries, eof };
  }

  /** NFSPROC3_READDIRPLUS — like READDIR but each entry carries attrs + fh. */
  async readdirplus(
    dirFh: Uint8Array,
    cookie: bigint,
    cookieVerifier: Uint8Array,
    dircount: number,
    maxcount: number,
    opts: CallOptions = {},
  ): Promise<ReaddirPlusReply> {
    if (cookieVerifier.length !== 8) {
      throw new Error("cookieVerifier must be 8 bytes");
    }
    const reply = await this.#nfsCall(NFSPROC3_READDIRPLUS, opts, (w) => {
      w.writeVarOpaque(dirFh);
      w.writeUint64(cookie);
      w.writeFixedOpaque(cookieVerifier);
      w.writeUint32(dircount);
      w.writeUint32(maxcount);
    });
    const status = reply.body.readUint32();
    const dirAttrs = readPostOpAttr(reply.body);
    if (status !== 0) return { status, dirAttrs };
    const verifier = reply.body.readFixedOpaque(8);
    const entries: DirEntryPlus3[] = [];
    while (reply.body.readBool()) {
      const fileId = reply.body.readUint64();
      const name = reply.body.readString(256);
      const cookieValue = reply.body.readUint64();
      const attrs = readPostOpAttr(reply.body);
      const fileHandle = readPostOpFh(reply.body);
      entries.push({ fileId, name, cookie: cookieValue, attrs, fileHandle });
    }
    const eof = reply.body.readBool();
    return { status, dirAttrs, cookieVerifier: verifier, entries, eof };
  }

  /** NFSPROC3_FSSTAT — filesystem space + file accounting. */
  async fsstat(fh: Uint8Array, opts: CallOptions = {}): Promise<FsstatReply> {
    const reply = await this.#nfsCall(NFSPROC3_FSSTAT, opts, (w) => w.writeVarOpaque(fh));
    const status = reply.body.readUint32();
    const attrs = readPostOpAttr(reply.body);
    if (status !== 0) return { status, attrs };
    return {
      status,
      attrs,
      tbytes: reply.body.readUint64(),
      fbytes: reply.body.readUint64(),
      abytes: reply.body.readUint64(),
      tfiles: reply.body.readUint64(),
      ffiles: reply.body.readUint64(),
      afiles: reply.body.readUint64(),
      invarsec: reply.body.readUint32(),
    };
  }

  /** NFSPROC3_FSINFO — server-side transfer caps + property bits. */
  async fsinfo(fh: Uint8Array, opts: CallOptions = {}): Promise<FsinfoReply> {
    const reply = await this.#nfsCall(NFSPROC3_FSINFO, opts, (w) => w.writeVarOpaque(fh));
    const status = reply.body.readUint32();
    const attrs = readPostOpAttr(reply.body);
    if (status !== 0) return { status, attrs };
    return {
      status,
      attrs,
      rtmax: reply.body.readUint32(),
      rtpref: reply.body.readUint32(),
      rtmult: reply.body.readUint32(),
      wtmax: reply.body.readUint32(),
      wtpref: reply.body.readUint32(),
      wtmult: reply.body.readUint32(),
      dtpref: reply.body.readUint32(),
      maxFileSize: reply.body.readUint64(),
      timeDelta: { seconds: reply.body.readUint32(), nseconds: reply.body.readUint32() },
      properties: reply.body.readUint32(),
    };
  }

  /** NFSPROC3_PATHCONF — POSIX path-info bits. */
  async pathconf(fh: Uint8Array, opts: CallOptions = {}): Promise<PathconfReply> {
    const reply = await this.#nfsCall(NFSPROC3_PATHCONF, opts, (w) => w.writeVarOpaque(fh));
    const status = reply.body.readUint32();
    const attrs = readPostOpAttr(reply.body);
    if (status !== 0) return { status, attrs };
    return {
      status,
      attrs,
      linkmax: reply.body.readUint32(),
      nameMax: reply.body.readUint32(),
      noTrunc: reply.body.readBool(),
      chownRestricted: reply.body.readBool(),
      caseInsensitive: reply.body.readBool(),
      casePreserving: reply.body.readBool(),
    };
  }

  /** NFSPROC3_COMMIT — flush UNSTABLE writes. */
  async commit(
    fh: Uint8Array,
    offset: bigint,
    count: number,
    opts: CallOptions = {},
  ): Promise<CommitReply> {
    const reply = await this.#nfsCall(NFSPROC3_COMMIT, opts, (w) => {
      w.writeVarOpaque(fh);
      w.writeUint64(offset);
      w.writeUint32(count);
    });
    const status = reply.body.readUint32();
    const wcc = readWccData(reply.body);
    if (status !== 0) return { status, wcc };
    return { status, wcc, verifier: reply.body.readFixedOpaque(8) };
  }

  // -------------------------------------------------------------------------

  async #nfsCall(
    procedure: number,
    opts: CallOptions,
    body: (w: XdrWriter) => void,
  ): Promise<RawReply> {
    const reply = await this.callRaw({
      program: NFS_PROGRAM,
      version: NFS_VERSION,
      procedure,
      credentials: opts.credentials,
      verifier: opts.verifier,
      body,
    });
    if (reply.acceptStatus !== ACCEPT_SUCCESS) {
      throw rpcEnvelopeError(`NFSPROC3_${procedure}`, reply);
    }
    return reply;
  }
}

// -----------------------------------------------------------------------------
// Wire-level decoders
// -----------------------------------------------------------------------------

export function readFattr3(r: XdrReader): Fattr3 {
  const type = r.readUint32();
  const mode = r.readUint32();
  const nlink = r.readUint32();
  const uid = r.readUint32();
  const gid = r.readUint32();
  const size = r.readUint64();
  const used = r.readUint64();
  const rdev1 = r.readUint32();
  const rdev2 = r.readUint32();
  const fsid = r.readUint64();
  const fileId = r.readUint64();
  const atime = { seconds: r.readUint32(), nseconds: r.readUint32() };
  const mtime = { seconds: r.readUint32(), nseconds: r.readUint32() };
  const ctime = { seconds: r.readUint32(), nseconds: r.readUint32() };
  return {
    type,
    mode,
    nlink,
    uid,
    gid,
    size,
    used,
    rdev1,
    rdev2,
    fsid,
    fileId,
    atime,
    mtime,
    ctime,
  };
}

export function readPostOpAttr(r: XdrReader): Fattr3 | null {
  return r.readBool() ? readFattr3(r) : null;
}

export function readPostOpFh(r: XdrReader): Uint8Array | null {
  return r.readBool() ? r.readVarOpaque(64) : null;
}

export function readWccAttr(r: XdrReader): WccAttr {
  return {
    size: r.readUint64(),
    mtime: { seconds: r.readUint32(), nseconds: r.readUint32() },
    ctime: { seconds: r.readUint32(), nseconds: r.readUint32() },
  };
}

export function readWccData(r: XdrReader): WccData {
  const pre = r.readBool() ? readWccAttr(r) : null;
  const post = r.readBool() ? readFattr3(r) : null;
  return { pre, post };
}

// -----------------------------------------------------------------------------
// Wire-level encoders
// -----------------------------------------------------------------------------

export function writeSattr3(w: XdrWriter, sattr: SetAttr3): void {
  if (sattr.mode !== undefined) {
    w.writeBool(true);
    w.writeUint32(sattr.mode);
  } else {
    w.writeBool(false);
  }
  if (sattr.uid !== undefined) {
    w.writeBool(true);
    w.writeUint32(sattr.uid);
  } else {
    w.writeBool(false);
  }
  if (sattr.gid !== undefined) {
    w.writeBool(true);
    w.writeUint32(sattr.gid);
  } else {
    w.writeBool(false);
  }
  if (sattr.size !== undefined) {
    w.writeBool(true);
    w.writeUint64(sattr.size);
  } else {
    w.writeBool(false);
  }
  if (sattr.atime === "server-time") {
    w.writeUint32(1);
  } else if (sattr.atime) {
    w.writeUint32(2);
    w.writeUint32(sattr.atime.seconds);
    w.writeUint32(sattr.atime.nseconds);
  } else {
    w.writeUint32(0);
  }
  if (sattr.mtime === "server-time") {
    w.writeUint32(1);
  } else if (sattr.mtime) {
    w.writeUint32(2);
    w.writeUint32(sattr.mtime.seconds);
    w.writeUint32(sattr.mtime.nseconds);
  } else {
    w.writeUint32(0);
  }
}

// -----------------------------------------------------------------------------
// Helpers
// -----------------------------------------------------------------------------

function rpcEnvelopeError(label: string, reply: RawReply): Error {
  return new Error(
    `NfsTestClient: ${label} returned non-success RPC envelope ` +
      `(replyStatus=${reply.replyStatus}, acceptStatus=${reply.acceptStatus})`,
  );
}

/** 8-byte zero verifier for cookieverf3 / writeverf3 seeding. */
export const ZERO_VERIFIER: Uint8Array = new Uint8Array(8);
