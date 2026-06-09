/**
 * NfsServer — TCP listener that dispatches MOUNT v3 and NFS v3 RPC calls.
 *
 * One shared port carries both programs. A typical client mount is:
 *   mount -o port=N,mountport=N 127.0.0.1:/<export> /<mountpoint>
 *
 * No `rpcbind` round-trip is required when the client is told the port up front.
 *
 * Each TCP connection owns:
 *   - one `RecordAssembler` for re-assembling fragmented RPC records
 *   - a sequential per-connection request loop (in-order replies, no
 *     interleaving) — NFSv3 over TCP allows multiplexing, but Linux/macOS
 *     clients work fine with strict ordering and it makes the surface easier
 *     to reason about.
 *
 * Lifecycle: `start()` resolves once the listener is bound; `stop()` closes
 * the listener and drops every active connection. The server keeps a `serverId`
 * across its lifetime; restart re-rolls it via the supplied provider, so old
 * file handles deterministically return `NFS3ERR_STALE`.
 */

import * as net from "node:net";
import { createHash } from "node:crypto";

import { type FileHandleCodec, makeFileHandleCodec } from "./file-handle.ts";
import { type MountContext, handleMount } from "./mount/handlers.ts";
import { MOUNT_PROGRAM } from "./mount/types.ts";
import { type NfsContext, handleNfs } from "./nfs/handlers/index.ts";
import { NFS_PROGRAM } from "./nfs/types.ts";
import type { FileSystemProvider } from "./provider/types.ts";
import { DuplicateRequestCache, isMutatingCall } from "./rpc/drc.ts";
import { WriteCache } from "./write/cache.ts";
import {
  AUTH_BADCRED,
  AUTH_NONE,
  AUTH_SYS,
  AUTH_TOOWEAK,
  parseRpcCall,
  readAuthSys,
  RPC_VERSION,
  writeAuthErrorReply,
  writeGarbageArgsReply,
  writeProgUnavailReply,
  writeRpcMismatchReply,
} from "./rpc/types.ts";
import { MOUNTPROC3_NULL } from "./mount/types.ts";
import { NFSPROC3_NULL } from "./nfs/types.ts";
import { frameRecord, RecordAssembler } from "./rpc/wire.ts";
import { XdrReader } from "./xdr/reader.ts";
import { XdrWriter } from "./xdr/writer.ts";

export interface NfsServerOptions {
  /** TCP port; `0` (default) picks an ephemeral port. */
  port?: number;
  /** Bind address; defaults to localhost only. */
  host?: string;
  /** Export path advertised in MNT replies. Defaults to `/`. */
  exportName?: string;
  /** Optional logger. Defaults to noop; use `console` to wire stderr. */
  logger?: ServerLogger;
  /**
   * Maximum entries in the duplicate-request cache. Cached
   * replies to mutating RPCs are retained so retransmitted xids don't
   * double-apply side effects. Default 64.
   */
  drcMaxEntries?: number;
  /**
   * Maximum number of distinct files with pending UNSTABLE writes buffered
   * in the server-owned write cache. When a new WRITE would exceed this cap,
   * the oldest file is force-flushed through the provider as FILE_SYNC before
   * the new chunk is buffered. Must be >= 1. Default 1024.
   */
  writeCacheMaxFiles?: number;
}

export interface ServerLogger {
  error(message: string, meta?: Record<string, unknown>): void;
  warn?(message: string, meta?: Record<string, unknown>): void;
  info?(message: string, meta?: Record<string, unknown>): void;
  debug?(message: string, meta?: Record<string, unknown>): void;
}

const NOOP_LOGGER: ServerLogger = { error() {} };

export interface NfsServerAddress {
  host: string;
  port: number;
}

export class NfsServer {
  readonly #provider: FileSystemProvider;
  readonly #port: number;
  readonly #host: string;
  readonly #exportName: string;
  readonly #logger: ServerLogger;
  readonly #sockets = new Set<net.Socket>();
  readonly #drcMaxEntries: number;
  readonly #drc: DuplicateRequestCache;
  readonly #writeCache: WriteCache;
  #server: net.Server | null = null;
  /**
   * Cached file-handle codec keyed by the provider's current serverId. When
   * the provider rotates its identity (e.g. simulating a daemon restart), the
   * codec is rebuilt on the next request so handles minted under the previous
   * generation deterministically resolve as STALE.
   */
  #cachedHandle: { codec: FileHandleCodec; serverId: Uint8Array } | null = null;

  constructor(provider: FileSystemProvider, options: NfsServerOptions = {}) {
    // LINK is hardcoded NFS3ERR_NOTSUPP at the handler layer (see
    // src/nfs/handlers/link.ts), so a provider that opts into FSF3_LINK
    // would advertise a capability the server can't honour. Reject the
    // mismatch at startup rather than letting it surface as a confusing
    // client-side error after MOUNT.
    if (provider.features?.hardlinks) {
      throw new Error(
        "provider advertises features.hardlinks but the LINK handler is not implemented",
      );
    }
    this.#provider = provider;
    this.#port = options.port ?? 0;
    this.#host = options.host ?? "127.0.0.1";
    this.#logger = options.logger ?? NOOP_LOGGER;
    this.#drcMaxEntries = options.drcMaxEntries ?? 64;
    this.#drc = new DuplicateRequestCache({ maxEntries: this.#drcMaxEntries });
    this.#writeCache = new WriteCache({ maxFiles: options.writeCacheMaxFiles });

    // Normalize the export name to be `/`-prefixed; clients send the
    // path verbatim and we just compare strings.
    const exportName = options.exportName ?? "/";
    this.#exportName = exportName.startsWith("/") ? exportName : `/${exportName}`;
  }

  /**
   * Resolve the file-handle codec for the provider's current serverId.
   * Re-derives a fresh codec whenever the provider rotates identity.
   */
  #fileHandleCodec(): FileHandleCodec {
    const current = this.#provider.serverId;
    const cached = this.#cachedHandle;
    if (cached && bytesEqual(cached.serverId, current)) {
      return cached.codec;
    }
    // Generation rotated: old fileIds belong to a vanished incarnation, so
    // any UNSTABLE writes still cached for them must be dropped — otherwise
    // a drain after restart would replay bytes into a reassigned file.
    if (cached) this.#writeCache.clear();
    const next = {
      codec: makeFileHandleCodec(current),
      // Defensive copy so caller mutations don't break the cache key.
      serverId: new Uint8Array(current),
    };
    this.#cachedHandle = next;
    return next.codec;
  }

  /** Start listening; resolves once the listener is bound. */
  async start(): Promise<NfsServerAddress> {
    if (this.#server) throw new Error("NfsServer already started");

    const server = net.createServer((socket) => {
      this.#handleConnection(socket);
    });
    this.#server = server;

    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (err: Error): void => {
          server.removeListener("error", onError);
          reject(err);
        };
        server.once("error", onError);
        server.listen(this.#port, this.#host, () => {
          server.removeListener("error", onError);
          resolve();
        });
      });
    } catch (err) {
      // Bind failed (EADDRINUSE, EACCES, etc.). Release the handle and clear
      // the field so a retry can proceed; otherwise
      // the next start() trips the "already started" guard above.
      this.#server = null;
      await new Promise<void>((resolve) => server.close(() => resolve()));
      throw err;
    }

    return this.address();
  }

  /** Stop the listener and tear down all live connections. */
  async stop(): Promise<void> {
    const server = this.#server;
    if (!server) return;

    this.#server = null;
    for (const socket of this.#sockets) {
      socket.destroy();
    }
    this.#sockets.clear();
    // UNSTABLE writes never survive a server stop; they were acked but not
    // flushed, and on restart we re-roll the serverId so the handles are
    // STALE regardless. Dropping the cache makes that explicit.
    this.#writeCache.clear();

    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }

  /** Resolved bound address (port may differ from `options.port` when 0). */
  address(): NfsServerAddress {
    const server = this.#server;
    if (!server) throw new Error("NfsServer not started");
    const addr = server.address();
    if (!addr || typeof addr === "string") {
      throw new Error("NfsServer bound to unexpected address type");
    }
    return { host: addr.address, port: addr.port };
  }

  #handleConnection(socket: net.Socket): void {
    this.#sockets.add(socket);
    socket.setNoDelay(true);

    const assembler = new RecordAssembler();
    // Per-connection request lock; replies must be sent in the order they
    // arrived to avoid confusing kernel clients with interleaved framing.
    let chain = Promise.resolve();
    const connectionId = connectionIdentity(socket);

    socket.on("data", (chunk: Buffer) => {
      const records = assembler.feed(toUint8(chunk));
      for (const record of records) {
        chain = chain.then(() => this.#processRecord(socket, record, connectionId));
      }
    });

    socket.on("error", (err) => {
      this.#logger.error("socket error", { err: err.message });
    });

    socket.on("close", () => {
      this.#sockets.delete(socket);
      assembler.reset();
    });
  }

  async #processRecord(
    socket: net.Socket,
    record: Uint8Array,
    connectionId: string,
  ): Promise<void> {
    let reply: Uint8Array;
    try {
      reply = await this.#dispatch(record, connectionId);
    } catch (err) {
      // Catastrophic failure handling the request; close the connection
      // so the client retries on a fresh one.
      this.#logger.error("unhandled dispatch failure", {
        err: err instanceof Error ? err.message : String(err),
      });
      socket.destroy();
      return;
    }

    if (socket.destroyed || socket.writableEnded) return;

    const framed = frameRecord(reply);
    socket.write(framed);
  }

  async #dispatch(record: Uint8Array, connectionId: string): Promise<Uint8Array> {
    const reader = new XdrReader(record);

    // xid + msgType pre-parse so even malformed payloads can be answered
    // with GARBAGE_ARGS that includes the right xid where possible.
    let xid = 0;
    try {
      const call = parseRpcCall(reader);
      xid = call.xid;

      if (call.body.rpcVersion !== RPC_VERSION) {
        const w = new XdrWriter();
        writeRpcMismatchReply(w, xid, RPC_VERSION, RPC_VERSION);
        return w.toBytes();
      }

      const { program, version, procedure, credentials } = call.body;
      const fileHandle = this.#fileHandleCodec();

      // Auth policy, in two layers:
      //
      //   1. Structural validation runs for every call, NULL included. If
      //      the flavor is AUTH_SYS the body must decode cleanly; a
      //      malformed struct is AUTH_BADCRED regardless of procedure so
      //      garbage can't ride in through the NULL carve-out.
      //   2. Flavor-strength policy only gates non-NULL traffic. NULL is a
      //      liveness ping (RFC 5531 §11) so any recognised flavor — plus
      //      any unknown flavor we don't implement — is tolerated there.
      //      Data-plane procedures require AUTH_SYS; AUTH_NONE is too weak
      //      and unknown flavors (AUTH_DH, RPCSEC_GSS, …) aren't wired up.
      if (credentials.flavor === AUTH_SYS) {
        try {
          readAuthSys(credentials.body);
        } catch (err) {
          this.#logger.warn?.("rejected malformed AUTH_SYS", {
            xid,
            err: err instanceof Error ? err.message : String(err),
          });
          const w = new XdrWriter();
          writeAuthErrorReply(w, xid, AUTH_BADCRED);
          return w.toBytes();
        }
      }

      const isNullProc =
        (program === NFS_PROGRAM && procedure === NFSPROC3_NULL) ||
        (program === MOUNT_PROGRAM && procedure === MOUNTPROC3_NULL);
      if (!isNullProc) {
        if (credentials.flavor === AUTH_NONE) {
          const w = new XdrWriter();
          writeAuthErrorReply(w, xid, AUTH_TOOWEAK);
          return w.toBytes();
        }
        if (credentials.flavor !== AUTH_SYS) {
          const w = new XdrWriter();
          writeAuthErrorReply(w, xid, AUTH_TOOWEAK);
          return w.toBytes();
        }
      }

      const mutating = isMutatingCall(program, procedure);
      let drcKey: string | null = null;
      if (mutating) {
        const serverGeneration = serverGenerationId(this.#provider);
        const clientId = duplicateRequestClientId(call, connectionId);
        const bodyFingerprint = requestFingerprint(record, reader.position);
        drcKey = this.#drc.key(
          serverGeneration,
          clientId,
          xid,
          program,
          version,
          procedure,
          bodyFingerprint,
        );
        const hit = this.#drc.lookup(drcKey);
        if (hit) {
          // Replay the cached reply bytes (or await an in-flight dispatch
          // whose reply we'll share).
          return await Promise.resolve(hit);
        }
      }

      const dispatchOnce = async (): Promise<Uint8Array> => {
        if (program === NFS_PROGRAM) {
          const ctx: NfsContext = {
            provider: this.#provider,
            fileHandle,
            writeCache: this.#writeCache,
          };
          return handleNfs(xid, procedure, version, reader, ctx);
        }
        if (program === MOUNT_PROGRAM) {
          const ctx: MountContext = {
            provider: this.#provider,
            exportName: this.#exportName,
            fileHandle,
          };
          return handleMount(xid, procedure, version, reader, ctx);
        }
        const w = new XdrWriter();
        writeProgUnavailReply(w, xid);
        return w.toBytes();
      };

      if (drcKey !== null) {
        const pending = dispatchOnce();
        this.#drc.beginPending(drcKey, pending);
        try {
          const reply = await pending;
          this.#drc.complete(drcKey, reply);
          return reply;
        } catch (err) {
          this.#drc.abort(drcKey);
          throw err;
        }
      }

      return await dispatchOnce();
    } catch (err) {
      // If we got the xid we use it; otherwise a 0 xid is the best we
      // can do — the client will close the connection and retry.
      this.#logger.warn?.("garbage args", {
        xid,
        err: err instanceof Error ? err.message : String(err),
      });
      const w = new XdrWriter();
      writeGarbageArgsReply(w, xid);
      return w.toBytes();
    }
  }
}

function toUint8(buf: Buffer): Uint8Array {
  // `Buffer` is a `Uint8Array` view but with potentially shared underlying
  // allocations; subarrays returned to assembler/reader code must outlive
  // the next `data` event, so make a defensive copy.
  return new Uint8Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function requestFingerprint(record: Uint8Array, bodyOffset: number): string {
  return createHash("sha256").update(record.subarray(bodyOffset)).digest("base64url");
}

function connectionIdentity(socket: net.Socket): string {
  return `${socket.remoteAddress ?? "unknown-client"}:${socket.remotePort ?? 0}`;
}

function serverGenerationId(provider: FileSystemProvider): string {
  return Buffer.from(provider.serverId).toString("hex");
}

function duplicateRequestClientId(
  call: ReturnType<typeof parseRpcCall>,
  connectionId: string,
): string {
  const { credentials } = call.body;
  if (credentials.flavor === AUTH_NONE && credentials.body.length === 0) {
    // AUTH_NONE carries no stable principal, so only dedupe within the
    // current TCP connection. Cross-connection replay needs auth identity.
    return `conn:${connectionId}`;
  }
  return `auth:${credentials.flavor}:${createHash("sha256").update(credentials.body).digest("base64url")}`;
}
