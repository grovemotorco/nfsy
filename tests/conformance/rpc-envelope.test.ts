/**
 * Conformance — RPC envelope (RFC 5531 §11, §9; RFC 1813 §2.1).
 *
 * The NFS data-plane is carried over ONC RPC v2 with record marking on TCP.
 * These tests pin down the wire-shape requirements that aren't NFS-specific:
 * RPC-version negotiation, program/procedure dispatch, garbage-args framing,
 * and authentication-flavor policy.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { MOUNT_PROGRAM, MOUNT_VERSION, MOUNTPROC3_NULL } from "../../src/mount/types.ts";
import {
  NFS_PROGRAM,
  NFS_VERSION,
  NFSPROC3_GETATTR,
  NFSPROC3_LINK,
  NFSPROC3_MKNOD,
  NFSPROC3_NULL,
} from "../../src/nfs/types.ts";
import {
  ACCEPT_GARBAGE_ARGS,
  ACCEPT_PROC_UNAVAIL,
  ACCEPT_PROG_MISMATCH,
  ACCEPT_PROG_UNAVAIL,
  ACCEPT_SUCCESS,
  AUTH_BADCRED,
  AUTH_NONE,
  AUTH_SYS,
  AUTH_TOOWEAK,
  MSG_ACCEPTED,
  MSG_DENIED,
  REJECT_AUTH_ERROR,
  RPC_VERSION,
} from "../../src/rpc/types.ts";
import { XdrWriter } from "../../src/xdr/writer.ts";
import { type TestEnv, startTestServer } from "../helpers/server.ts";

describe("Conformance — ONC RPC v2 envelope (RFC 5531)", () => {
  let env: TestEnv;

  beforeEach(async () => {
    env = await startTestServer();
  });

  afterEach(async () => {
    await env.cleanup();
  });

  it("RFC 5531 §11 — unknown program returns ACCEPTED/PROG_UNAVAIL", async () => {
    const reply = await env.client.callRaw({
      program: 999_999, // not NFS, not MOUNT
      version: 1,
      procedure: 0,
    });
    expect(reply.replyStatus).toBe(MSG_ACCEPTED);
    expect(reply.acceptStatus).toBe(ACCEPT_PROG_UNAVAIL);
  });

  it("RFC 5531 §11 — unknown NFS procedure returns ACCEPTED/PROC_UNAVAIL", async () => {
    const reply = await env.client.callRaw({
      program: NFS_PROGRAM,
      version: NFS_VERSION,
      procedure: 99, // not in 0..21
    });
    expect(reply.replyStatus).toBe(MSG_ACCEPTED);
    expect(reply.acceptStatus).toBe(ACCEPT_PROC_UNAVAIL);
  });

  it("RFC 5531 §11 — wrong NFS version returns PROG_MISMATCH with low/high range", async () => {
    const reply = await env.client.callRaw({
      program: NFS_PROGRAM,
      version: NFS_VERSION + 1,
      procedure: NFSPROC3_NULL,
    });
    expect(reply.replyStatus).toBe(MSG_ACCEPTED);
    expect(reply.acceptStatus).toBe(ACCEPT_PROG_MISMATCH);
    expect(reply.body.readUint32()).toBe(NFS_VERSION); // low
    expect(reply.body.readUint32()).toBe(NFS_VERSION); // high
  });

  it("RFC 5531 §11 — wrong MOUNT version returns PROG_MISMATCH with low/high range", async () => {
    const reply = await env.client.callRaw({
      program: MOUNT_PROGRAM,
      version: MOUNT_VERSION + 1,
      procedure: MOUNTPROC3_NULL,
    });
    expect(reply.acceptStatus).toBe(ACCEPT_PROG_MISMATCH);
    expect(reply.body.readUint32()).toBe(MOUNT_VERSION);
    expect(reply.body.readUint32()).toBe(MOUNT_VERSION);
  });

  it("RFC 5531 §11 — truncated procedure args surface as ACCEPTED/GARBAGE_ARGS", async () => {
    // Build a valid-looking GETATTR call but ship it without a file handle.
    // The handler-layer reader will under-run.
    const reply = await env.client.callRaw({
      program: NFS_PROGRAM,
      version: NFS_VERSION,
      procedure: NFSPROC3_GETATTR,
      // No body = no file handle; XdrReader trips an underrun, server
      // converts to GARBAGE_ARGS.
    });
    expect(reply.acceptStatus).toBe(ACCEPT_GARBAGE_ARGS);
  });

  it("RFC 5531 §9 — non-NULL data-plane call with AUTH_NONE returns DENIED/AUTH_TOOWEAK", async () => {
    const reply = await env.client.callRaw({
      program: NFS_PROGRAM,
      version: NFS_VERSION,
      procedure: NFSPROC3_GETATTR,
      credentials: { flavor: AUTH_NONE, body: new Uint8Array(0) },
      body: (w) => w.writeVarOpaque(env.rootFh),
    });
    expect(reply.replyStatus).toBe(MSG_DENIED);
    // For DENIED replies, `acceptStatus` carries the reject reason.
    expect(reply.acceptStatus).toBe(REJECT_AUTH_ERROR);
    // Followed by the auth_stat code.
    expect(reply.body.readUint32()).toBe(AUTH_TOOWEAK);
  });

  it("RFC 5531 §9 — malformed AUTH_SYS body is DENIED/AUTH_BADCRED", async () => {
    const reply = await env.client.callRaw({
      program: NFS_PROGRAM,
      version: NFS_VERSION,
      procedure: NFSPROC3_GETATTR,
      // Flavor=AUTH_SYS but body too short to decode the struct.
      credentials: { flavor: AUTH_SYS, body: new Uint8Array([0, 0, 0, 1]) },
    });
    expect(reply.replyStatus).toBe(MSG_DENIED);
    expect(reply.acceptStatus).toBe(REJECT_AUTH_ERROR);
    expect(reply.body.readUint32()).toBe(AUTH_BADCRED);
  });

  it("RFC 1813 §2 — NULL procedures accept AUTH_NONE (liveness ping carve-out)", async () => {
    // MOUNTPROC3_NULL.
    const m = await env.client.callRaw({
      program: MOUNT_PROGRAM,
      version: MOUNT_VERSION,
      procedure: MOUNTPROC3_NULL,
      credentials: { flavor: AUTH_NONE, body: new Uint8Array(0) },
    });
    expect(m.replyStatus).toBe(MSG_ACCEPTED);
    expect(m.acceptStatus).toBe(ACCEPT_SUCCESS);
    // NFSPROC3_NULL.
    const n = await env.client.callRaw({
      program: NFS_PROGRAM,
      version: NFS_VERSION,
      procedure: NFSPROC3_NULL,
      credentials: { flavor: AUTH_NONE, body: new Uint8Array(0) },
    });
    expect(n.replyStatus).toBe(MSG_ACCEPTED);
    expect(n.acceptStatus).toBe(ACCEPT_SUCCESS);
  });

  it("RFC 5531 §11 — WRITE count vs payload length mismatch is GARBAGE_ARGS", async () => {
    // claim 10, ship 3.
    const reply = await env.client.callRaw({
      program: NFS_PROGRAM,
      version: NFS_VERSION,
      procedure: 7, // NFSPROC3_WRITE
      body: (w: XdrWriter) => {
        w.writeVarOpaque(env.rootFh); // dir handle is fine — server faults at body parse
        w.writeUint64(0n);
        w.writeUint32(10); // declared count
        w.writeUint32(2); // stable=FILE_SYNC
        w.writeVarOpaque(new Uint8Array([1, 2, 3])); // actual = 3
      },
    });
    expect(reply.acceptStatus).toBe(ACCEPT_GARBAGE_ARGS);
  });

  it("RFC 5531 §11 — malformed LINK args still surface as GARBAGE_ARGS before NOTSUPP", async () => {
    const reply = await env.client.callRaw({
      program: NFS_PROGRAM,
      version: NFS_VERSION,
      procedure: NFSPROC3_LINK,
      body: (w: XdrWriter) => {
        w.writeVarOpaque(env.rootFh);
        // Truncated here: missing link.dir and name.
      },
    });
    expect(reply.acceptStatus).toBe(ACCEPT_GARBAGE_ARGS);
  });

  it("RFC 5531 §11 — malformed MKNOD args still surface as GARBAGE_ARGS before NOTSUPP", async () => {
    const reply = await env.client.callRaw({
      program: NFS_PROGRAM,
      version: NFS_VERSION,
      procedure: NFSPROC3_MKNOD,
      body: (w: XdrWriter) => {
        w.writeVarOpaque(env.rootFh);
        w.writeString("fifo");
        // Truncated here: missing mknoddata3 discriminator/payload.
      },
    });
    expect(reply.acceptStatus).toBe(ACCEPT_GARBAGE_ARGS);
  });
});

describe("Conformance — RPC version negotiation", () => {
  it("RFC 5531 §9 — wrong rpcvers number triggers RPC_MISMATCH (rejected reply)", async () => {
    const env = await startTestServer();
    try {
      // We can't use `callRaw` directly because it hardcodes RPC_VERSION.
      // Build the record by hand and use `sendPreBuilt`.
      const xid = env.client.allocateXid();
      const w = new XdrWriter();
      w.writeUint32(xid);
      w.writeUint32(0); // CALL
      w.writeUint32(99); // wrong RPC version
      w.writeUint32(NFS_PROGRAM);
      w.writeUint32(NFS_VERSION);
      w.writeUint32(NFSPROC3_NULL);
      w.writeUint32(AUTH_NONE);
      w.writeVarOpaque(new Uint8Array(0));
      w.writeUint32(AUTH_NONE);
      w.writeVarOpaque(new Uint8Array(0));

      const reply = await env.client.sendPreBuilt(w.toBytes(), xid);
      expect(reply.replyStatus).toBe(MSG_DENIED);
      // Reject discriminator: 0 = RPC_MISMATCH.
      expect(reply.acceptStatus).toBe(0);
      expect(reply.body.readUint32()).toBe(RPC_VERSION); // low
      expect(reply.body.readUint32()).toBe(RPC_VERSION); // high
    } finally {
      await env.cleanup();
    }
  });
});
