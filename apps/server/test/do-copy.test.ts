import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
  type ClientFrame,
  decodeServerFrame,
  encodeFrame,
  type ServerFrame,
} from "@oa/bus-protocol";
import { newId } from "@oa/shared";
import { describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import {
  AUTHZ_AT_HEADER,
  type BusHub,
  CONNECT_DO_PATH,
  MACHINE_ID_HEADER,
  MACHINE_LABEL_HEADER,
} from "../src/bus/hub.js";
import type { Env } from "../src/env.js";
import type { RuntimeStub } from "../src/runtime/do.js";
import { DO_COPY_PATH } from "../src/runtime/do-copy.js";
import {
  copyDoObject,
  type DoCopyableStub,
  DoCopyConflictError,
  MIN_CHUNK_BYTES,
} from "../src/runtime/do-snapshot.js";
import {
  importRecipient,
  SEAL_INFO,
  type SealedSecrets,
  sealKey,
} from "../src/runtime/secret-carry.js";
import { b64urlDecode } from "../src/util/crypto.js";
import { hello, trackSocket, up } from "./bus/helpers.js";
import { callWorker, E, limiter } from "./mcp-helpers.js";

const KEY = "d".repeat(32);

function requireNs<T extends Rpc.DurableObjectBranded>(
  ns: DurableObjectNamespace<T> | undefined,
  name: string,
): DurableObjectNamespace<T> {
  if (!ns) throw new Error(`missing test DO binding ${name}`);
  return ns;
}

/** Wraps a real DO namespace with a name prefix so source and target hit distinct real DOs. */
function prefixedNs<T extends Rpc.DurableObjectBranded>(
  ns: DurableObjectNamespace<T>,
  prefix: string,
): DurableObjectNamespace<T> {
  return {
    idFromName: (name: string) => ns.idFromName(`${prefix}${name}`),
    idFromString: (id: string) => ns.idFromString(id),
    newUniqueId: (opts?: DurableObjectNamespaceNewUniqueIdOptions) =>
      ns.newUniqueId(opts),
    get: (
      id: DurableObjectId,
      opts?: DurableObjectNamespaceGetDurableObjectOptions,
    ) => ns.get(id, opts),
    getByName: (
      name: string,
      opts?: DurableObjectNamespaceGetDurableObjectOptions,
    ) => ns.getByName(`${prefix}${name}`, opts),
    jurisdiction: (j: DurableObjectJurisdiction) => ns.jurisdiction(j),
  } as unknown as DurableObjectNamespace<T>;
}

const passAnon = limiter(1_000_000);
const passHooks = limiter(1_000_000);

function copyEnv(prefix: string, over: Record<string, unknown> = {}): Env {
  const busHub = requireNs(env.BUS_HUB, "BUS_HUB");
  const docRoom = requireNs(env.DOC_ROOM, "DOC_ROOM");
  const dirSync = requireNs(env.DIRECTORY_SYNC, "DIRECTORY_SYNC");
  const presence = requireNs(env.USER_PRESENCE, "USER_PRESENCE");
  return E({
    DO_COPY_KEY: KEY,
    RL_ANON: passAnon.RL_ANON,
    RL_HOOKS: passHooks.RL_ANON,
    ARTIFACT_RUNTIME: prefixedNs(env.ARTIFACT_RUNTIME, `${prefix}:dst:`),
    BUS_HUB: prefixedNs(busHub, `${prefix}:dst:`),
    DOC_ROOM: prefixedNs(docRoom, `${prefix}:dst:`),
    DIRECTORY_SYNC: prefixedNs(dirSync, `${prefix}:dst:`),
    USER_PRESENCE: prefixedNs(presence, `${prefix}:dst:`),
    DO_COPY_SOURCE_ARTIFACT_RUNTIME: prefixedNs(
      env.ARTIFACT_RUNTIME,
      `${prefix}:src:`,
    ),
    DO_COPY_SOURCE_BUS_HUB: prefixedNs(busHub, `${prefix}:src:`),
    DO_COPY_SOURCE_DOC_ROOM: prefixedNs(docRoom, `${prefix}:src:`),
    DO_COPY_SOURCE_DIRECTORY_SYNC: prefixedNs(dirSync, `${prefix}:src:`),
    DO_COPY_SOURCE_USER_PRESENCE: prefixedNs(presence, `${prefix}:src:`),
    ...over,
  }) as unknown as Env;
}

async function post(
  e: unknown,
  init: {
    key?: string;
    body?: string;
    host?: string;
    path?: string;
  } = {},
) {
  return callWorker(
    new Request(
      `https://${init.host ?? "app.localhost"}${init.path ?? DO_COPY_PATH}`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "cf-connecting-ip": "198.51.100.211",
          ...(init.key ? { authorization: `Bearer ${init.key}` } : {}),
        },
        ...(init.body !== undefined ? { body: init.body } : {}),
      },
    ),
    e,
  );
}

async function same404(r: Response, e: unknown) {
  const ref = await post(e, { path: "/__oa/no-such-route", body: "{}" });
  expect(ref.status).toBe(404);
  expect(r.status).toBe(404);
  expect(r.headers.get("content-type")).toBe(ref.headers.get("content-type"));
  expect(await r.text()).toBe(await ref.text());
}

describe("Durable Object export and import", () => {
  it("copies ArtifactRuntime SQLite docs, comments, KV and alarm", async () => {
    const tag = newId();
    const srcStub = env.ARTIFACT_RUNTIME.get(
      env.ARTIFACT_RUNTIME.idFromName(`do-copy-art-src:${tag}`),
    );
    const dstStub = env.ARTIFACT_RUNTIME.get(
      env.ARTIFACT_RUNTIME.idFromName(`do-copy-art-dst:${tag}`),
    );
    const srcRt = srcStub as unknown as RuntimeStub;
    const dstRt = dstStub as unknown as RuntimeStub;
    const futureAlarm = Date.now() + 3_600_000;

    await srcRt.set("notes", "n1", { title: "Hello", count: 42 }, "u:owner");
    await srcRt.set(
      "notes",
      "n2",
      { title: "World", nested: [1, 2] },
      "u:owner",
    );
    await runInDurableObject(srcStub, async (_instance, state) => {
      await state.storage.put("pushRecipient", "user-owner-1");
      await state.storage.setAlarm(futureAlarm);
    });

    const summary = await copyDoObject(
      srcStub as unknown as DoCopyableStub,
      dstStub as unknown as DoCopyableStub,
    );
    expect(summary.empty).toBe(false);
    expect(summary.chunks).toBe(1);
    expect(summary.kvEntries).toBe(1);
    expect(summary.alarm).toBe(futureAlarm);

    const doc1 = await dstRt.get("notes", "n1");
    expect(doc1?.data).toEqual({ title: "Hello", count: 42 });
    const doc2 = await dstRt.get("notes", "n2");
    expect(doc2?.data).toEqual({ title: "World", nested: [1, 2] });
    await runInDurableObject(dstStub, async (_instance, state) => {
      expect(await state.storage.get("pushRecipient")).toBe("user-owner-1");
      expect(await state.storage.getAlarm()).toBe(futureAlarm);
    });
  });

  it("copies BusHub roles, non-contiguous rowids, KV and alarm", async () => {
    const tag = newId();
    const busNs = requireNs(env.BUS_HUB, "BUS_HUB");
    const srcStub = busNs.get(busNs.idFromName(`bus:src:${tag}`));
    const dstStub = busNs.get(busNs.idFromName(`bus:dst:${tag}`));
    const futureAlarm = Date.now() + 3_600_000;

    await srcStub.putRole("default", "reviewer", null);
    await runInDurableObject(srcStub, async (_instance, state) => {
      const now = Date.now();
      state.storage.sql.exec(
        "INSERT INTO receipts (_rowid_, id, org_id, namespace, to_name, from_agent, from_name, state, size, created_at, expires_at) VALUES (5, 'r5', 'owner', 'default', 'b', 'a', 'a', 'delivered', 12, ?, ?)",
        now,
        now + 60_000,
      );
      state.storage.sql.exec(
        "INSERT INTO receipts (_rowid_, id, org_id, namespace, to_name, from_agent, from_name, state, size, created_at, expires_at) VALUES (19, 'r19', 'owner', 'default', 'b', 'a', 'a', 'delivered', 12, ?, ?)",
        now,
        now + 60_000,
      );
      await state.storage.put("observedRelease", "0.304.2");
      await state.storage.setAlarm(futureAlarm);
    });

    const summary = await copyDoObject(
      srcStub as unknown as DoCopyableStub,
      dstStub as unknown as DoCopyableStub,
    );
    expect(summary.empty).toBe(false);
    expect(summary.kvEntries).toBe(1);
    expect(summary.alarm).toBe(futureAlarm);

    const roles = await dstStub.listRoles();
    expect(roles.map((r) => r.name)).toContain("reviewer");
    await runInDurableObject(dstStub, async (_instance, state) => {
      const rids = state.storage.sql
        .exec<{ rid: number; id: string }>(
          "SELECT _rowid_ AS rid, id FROM receipts ORDER BY _rowid_",
        )
        .toArray();
      expect(rids).toEqual([
        { rid: 5, id: "r5" },
        { rid: 19, id: "r19" },
      ]);
      expect(await state.storage.get("observedRelease")).toBe("0.304.2");
      expect(await state.storage.getAlarm()).toBe(futureAlarm);
    });
  });

  it("copies DocRoom BLOB snapshot, AUTOINCREMENT sqlite_sequence, clients and alarm and reloads memory", async () => {
    const tag = newId();
    const docNs = requireNs(env.DOC_ROOM, "DOC_ROOM");
    const srcStub = docNs.get(docNs.idFromName(`doc-src:${tag}`));
    const dstStub = docNs.get(docNs.idFromName(`doc-dst:${tag}`));
    const futureAlarm = Date.now() + 3_600_000;

    const ydoc = new Y.Doc();
    ydoc.getText("body").insert(0, "hello collaborative world");
    const snap = Y.encodeStateAsUpdate(ydoc);
    const sv = Y.encodeStateVector(ydoc);
    ydoc.destroy();

    await runInDurableObject(srcStub, async (_instance, state) => {
      const now = Date.now();
      state.storage.sql.exec(
        "INSERT INTO snapshot (id, state, sv, bytes) VALUES (1, ?, ?, ?)",
        snap,
        sv,
        snap.byteLength,
      );
      state.storage.sql.exec(
        "INSERT INTO updates (seq, data, at) VALUES (7, ?, ?)",
        snap,
        now,
      );
      state.storage.sql.exec(
        "INSERT OR REPLACE INTO meta (k, v) VALUES ('sv', ?)",
        sv,
      );
      state.storage.sql.exec(
        "INSERT INTO clients (client, actor) VALUES (101, 'u:alice')",
      );
      await state.storage.setAlarm(futureAlarm);
    });

    // Wake destination first so in-memory caches start at 0 before import.
    expect(await dstStub.size()).toBe(0);

    const summary = await copyDoObject(
      srcStub as unknown as DoCopyableStub,
      dstStub as unknown as DoCopyableStub,
    );
    expect(summary.empty).toBe(false);
    expect(summary.alarm).toBe(futureAlarm);

    // Reloaded in-memory snapBytes + rowBytes reflect imported BLOBs.
    expect(await dstStub.size()).toBe(snap.byteLength * 2);
    await runInDurableObject(dstStub, async (_instance, state) => {
      const seq = state.storage.sql
        .exec<{ seq: number }>(
          "SELECT seq FROM sqlite_sequence WHERE name = 'updates'",
        )
        .toArray();
      expect(seq[0]?.seq).toBe(7);
      const client = state.storage.sql
        .exec<{ actor: string }>("SELECT actor FROM clients WHERE client = 101")
        .toArray();
      expect(client[0]?.actor).toBe("u:alice");
      expect(await state.storage.getAlarm()).toBe(futureAlarm);
    });
  });

  it("copies DirectorySync SQLite tables and alarm", async () => {
    const tag = newId();
    const syncNs = requireNs(env.DIRECTORY_SYNC, "DIRECTORY_SYNC");
    const srcStub = syncNs.get(syncNs.idFromName(`sync-src:${tag}`));
    const dstStub = syncNs.get(syncNs.idFromName(`sync-dst:${tag}`));
    const futureAlarm = Date.now() + 3_600_000;

    await runInDurableObject(srcStub, async (_instance, state) => {
      state.storage.sql.exec(
        "INSERT OR REPLACE INTO kv (k, v) VALUES ('mode', ?)",
        JSON.stringify("auto"),
      );
      await state.storage.setAlarm(futureAlarm);
    });

    const summary = await copyDoObject(
      srcStub as unknown as DoCopyableStub,
      dstStub as unknown as DoCopyableStub,
    );
    expect(summary.empty).toBe(false);
    expect(summary.alarm).toBe(futureAlarm);

    await runInDurableObject(dstStub, async (_instance, state) => {
      const row = state.storage.sql
        .exec<{ v: string }>("SELECT v FROM kv WHERE k = 'mode'")
        .toArray();
      expect(row[0]?.v).toBe(JSON.stringify("auto"));
      expect(await state.storage.getAlarm()).toBe(futureAlarm);
    });
  });

  it("copies UserPresence SQLite tables and alarm", async () => {
    const tag = newId();
    const presNs = requireNs(env.USER_PRESENCE, "USER_PRESENCE");
    const srcStub = presNs.get(presNs.idFromName(`pres-src:${tag}`));
    const dstStub = presNs.get(presNs.idFromName(`pres-dst:${tag}`));
    const futureAlarm = Date.now() + 3_600_000;

    await srcStub.touch("art-1", Date.now());
    await runInDurableObject(srcStub, async (_instance, state) => {
      await state.storage.setAlarm(futureAlarm);
    });

    const summary = await copyDoObject(
      srcStub as unknown as DoCopyableStub,
      dstStub as unknown as DoCopyableStub,
    );
    expect(summary.empty).toBe(false);
    expect(summary.alarm).toBe(futureAlarm);

    await runInDurableObject(dstStub, async (_instance, state) => {
      const rows = state.storage.sql
        .exec<{ artifact_id: string }>(
          "SELECT artifact_id FROM seen ORDER BY artifact_id",
        )
        .toArray();
      expect(rows.map((r) => r.artifact_id)).toEqual(["art-1"]);
      expect(await state.storage.getAlarm()).toBe(futureAlarm);
    });
  });

  it("streams across multiple chunks when state exceeds maxChunkBytes", async () => {
    const tag = newId();
    const srcStub = env.ARTIFACT_RUNTIME.get(
      env.ARTIFACT_RUNTIME.idFromName(`chunk-src:${tag}`),
    );
    const dstStub = env.ARTIFACT_RUNTIME.get(
      env.ARTIFACT_RUNTIME.idFromName(`chunk-dst:${tag}`),
    );
    const srcRt = srcStub as unknown as RuntimeStub;
    const dstRt = dstStub as unknown as RuntimeStub;
    const payload = "x".repeat(4000);
    for (let i = 0; i < 8; i++) {
      await srcRt.set("bulk", `d${i}`, { i, payload }, "u:owner");
    }
    await runInDurableObject(srcStub, async (_instance, state) => {
      await state.storage.put("k1", { v: "a".repeat(2000) });
      await state.storage.put("k2", { v: "b".repeat(2000) });
    });

    const summary = await copyDoObject(
      srcStub as unknown as DoCopyableStub,
      dstStub as unknown as DoCopyableStub,
      { maxChunkBytes: MIN_CHUNK_BYTES },
    );
    expect(summary.chunks).toBeGreaterThanOrEqual(3);
    expect(summary.kvEntries).toBe(2);

    for (let i = 0; i < 8; i++) {
      const doc = await dstRt.get("bulk", `d${i}`);
      expect(doc?.data).toEqual({ i, payload });
    }
    await runInDurableObject(dstStub, async (_instance, state) => {
      expect(await state.storage.get("k1")).toEqual({ v: "a".repeat(2000) });
      expect(await state.storage.get("k2")).toEqual({ v: "b".repeat(2000) });
    });
  });

  it("handles empty source with clearIfEmpty false vs true", async () => {
    const tag = newId();
    const srcStub = env.ARTIFACT_RUNTIME.get(
      env.ARTIFACT_RUNTIME.idFromName(`empty-src:${tag}`),
    );
    const dstStub = env.ARTIFACT_RUNTIME.get(
      env.ARTIFACT_RUNTIME.idFromName(`empty-dst:${tag}`),
    );
    const dstRt = dstStub as unknown as RuntimeStub;
    await dstRt.set("stale", "s1", { old: true }, "u:owner");

    const skipped = await copyDoObject(
      srcStub as unknown as DoCopyableStub,
      dstStub as unknown as DoCopyableStub,
      { clearIfEmpty: false },
    );
    expect(skipped.empty).toBe(true);
    expect(skipped.cleared).toBe(false);
    expect((await dstRt.get("stale", "s1"))?.data).toEqual({ old: true });

    const cleared = await copyDoObject(
      srcStub as unknown as DoCopyableStub,
      dstStub as unknown as DoCopyableStub,
      { clearIfEmpty: true },
    );
    expect(cleared.empty).toBe(true);
    expect(cleared.cleared).toBe(true);
    expect(await dstRt.get("stale", "s1")).toBeNull();
  });

  it("copies the schema of a BusHub that holds no rows, KV or alarm, and verifies it", async () => {
    const tag = newId();
    const busNs = requireNs(env.BUS_HUB, "BUS_HUB");
    const srcStub = busNs.get(busNs.idFromName(`bus:schema-src:${tag}`));
    const dstStub = busNs.get(busNs.idFromName(`bus:schema-dst:${tag}`));
    const schemaOf = (sql: SqlStorage) =>
      sql
        .exec<{ type: string; name: string }>(
          `SELECT type, name FROM sqlite_master
           WHERE type IN ('table', 'index', 'trigger')
             AND substr(name, 1, 7) != 'sqlite_' AND substr(name, 1, 4) != '_cf_'
           ORDER BY type, name`,
        )
        .toArray();

    // The source holds the schema its constructor built, and nothing else:
    // deleteAll drops the schema too, so the DDL is read first and run again.
    const srcSchema = await runInDurableObject(
      srcStub,
      async (_instance, state) => {
        const ddl = state.storage.sql
          .exec<{ sql: string }>(
            `SELECT sql FROM sqlite_master
             WHERE type IN ('table', 'index', 'trigger') AND sql IS NOT NULL
               AND substr(name, 1, 7) != 'sqlite_' AND substr(name, 1, 4) != '_cf_'
             ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 ELSE 2 END, name`,
          )
          .toArray()
          .map((r) => r.sql);
        await state.storage.deleteAlarm();
        await state.storage.deleteAll();
        for (const s of ddl) state.storage.sql.exec(s);
        const schema = schemaOf(state.storage.sql);
        return { schema, alarm: await state.storage.getAlarm() };
      },
    );
    expect(srcSchema.schema.length).toBeGreaterThan(0);
    await runInDurableObject(srcStub, async (_instance, state) => {
      const rows = state.storage.sql
        .exec<{ name: string }>(
          `SELECT name FROM sqlite_master WHERE type = 'table'
             AND substr(name, 1, 7) != 'sqlite_' AND substr(name, 1, 4) != '_cf_'`,
        )
        .toArray();
      for (const { name } of rows) {
        const n = state.storage.sql
          .exec<{ n: number }>(`SELECT count(*) AS n FROM "${name}"`)
          .one().n;
        expect(n).toBe(0);
      }
      expect(await state.storage.list({ limit: 1 })).toHaveProperty("size", 0);
    });
    expect(srcSchema.alarm).toBeNull();

    // The target holds a role the copy must clear.
    await dstStub.putRole("default", "stale", null);

    const summary = await copyDoObject(
      srcStub as unknown as DoCopyableStub,
      dstStub as unknown as DoCopyableStub,
      { clearIfEmpty: true },
    );
    expect(summary.empty).toBe(true);
    expect(summary.cleared).toBe(true);
    expect(summary.differences).toEqual([]);
    expect(summary.verified).toBe(true);
    expect(summary.targetFingerprint).toBe(summary.sourceFingerprint);

    await runInDurableObject(dstStub, async (_instance, state) => {
      expect(schemaOf(state.storage.sql)).toEqual(srcSchema.schema);
      const roles = state.storage.sql
        .exec<{ n: number }>("SELECT count(*) AS n FROM roles")
        .one().n;
      expect(roles).toBe(0);
    });
  });

  it("rejects with DoCopyConflictError and wipes target when source mutates between chunks", async () => {
    const tag = newId();
    const srcStub = env.ARTIFACT_RUNTIME.get(
      env.ARTIFACT_RUNTIME.idFromName(`race-src:${tag}`),
    );
    const dstStub = env.ARTIFACT_RUNTIME.get(
      env.ARTIFACT_RUNTIME.idFromName(`race-dst:${tag}`),
    );
    const srcRt = srcStub as unknown as RuntimeStub;
    const dstRt = dstStub as unknown as RuntimeStub;
    const payload = "x".repeat(4000);
    for (let i = 0; i < 8; i++) {
      await srcRt.set("bulk", `d${i}`, { i, payload }, "u:owner");
    }

    let mutated = false;
    const srcCopyable = srcStub as unknown as DoCopyableStub;
    const racingSource: DoCopyableStub = {
      closeSocketsForCopy: () => srcCopyable.closeSocketsForCopy(),
      resumeAfterCopy: () => srcCopyable.resumeAfterCopy(),
      async exportStorage(opts) {
        const res = await srcCopyable.exportStorage(opts);
        if (!mutated && res.kind === "begin") {
          mutated = true;
          // In-place update on an already-exported row keeps rowCount identical.
          await srcRt.set(
            "bulk",
            "d0",
            { i: 0, payload: "MUTATED" },
            "u:owner",
          );
        }
        return res;
      },
      importStorage: (op) => srcCopyable.importStorage(op),
    };

    await expect(
      copyDoObject(racingSource, dstStub as unknown as DoCopyableStub, {
        maxChunkBytes: MIN_CHUNK_BYTES,
      }),
    ).rejects.toThrow(DoCopyConflictError);
    expect(mutated).toBe(true);
    // Partial import is wiped on conflict.
    expect(await dstRt.get("bulk", "d0")).toBeNull();

    // Retry once source is stable succeeds with the updated state.
    const retried = await copyDoObject(
      srcCopyable,
      dstStub as unknown as DoCopyableStub,
      { maxChunkBytes: MIN_CHUNK_BYTES },
    );
    expect(retried.chunks).toBeGreaterThanOrEqual(2);
    expect((await dstRt.get("bulk", "d0"))?.data).toEqual({
      i: 0,
      payload: "MUTATED",
    });
  });

  it("rejects with DoCopyConflictError on WITHOUT ROWID OFFSET shift between chunks", async () => {
    const tag = newId();
    const syncNs = requireNs(env.DIRECTORY_SYNC, "DIRECTORY_SYNC");
    const srcStub = syncNs.get(syncNs.idFromName(`race-sync-src:${tag}`));
    const dstStub = syncNs.get(syncNs.idFromName(`race-sync-dst:${tag}`));

    await runInDurableObject(srcStub, async (_i, state) => {
      const val = JSON.stringify("v".repeat(4000));
      for (let i = 0; i < 8; i++) {
        state.storage.sql.exec(
          "INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)",
          `k${String(i).padStart(2, "0")}`,
          val,
        );
      }
    });

    let shifted = false;
    const srcCopyable = srcStub as unknown as DoCopyableStub;
    const shiftingSource: DoCopyableStub = {
      closeSocketsForCopy: () => srcCopyable.closeSocketsForCopy(),
      resumeAfterCopy: () => srcCopyable.resumeAfterCopy(),
      async exportStorage(opts) {
        const res = await srcCopyable.exportStorage(opts);
        if (!shifted && res.kind === "begin") {
          shifted = true;
          await runInDurableObject(srcStub, async (_i, state) => {
            state.storage.sql.exec("DELETE FROM kv WHERE k = 'k00'");
            state.storage.sql.exec(
              "INSERT OR REPLACE INTO kv (k, v) VALUES ('k99', ?)",
              JSON.stringify("after-shift"),
            );
          });
        }
        return res;
      },
      importStorage: (op) => srcCopyable.importStorage(op),
    };

    await expect(
      copyDoObject(shiftingSource, dstStub as unknown as DoCopyableStub, {
        maxChunkBytes: MIN_CHUNK_BYTES,
      }),
    ).rejects.toThrow(DoCopyConflictError);
    expect(shifted).toBe(true);

    // Retry once stable copies exact post-shift rows.
    await copyDoObject(srcCopyable, dstStub as unknown as DoCopyableStub, {
      maxChunkBytes: MIN_CHUNK_BYTES,
    });
    await runInDurableObject(dstStub, async (_i, state) => {
      const keys = state.storage.sql
        .exec<{ k: string }>("SELECT k FROM kv ORDER BY k")
        .toArray()
        .map((r) => r.k);
      expect(keys).toEqual([
        "k01",
        "k02",
        "k03",
        "k04",
        "k05",
        "k06",
        "k07",
        "k99",
      ]);
    });
  });

  it("flushes BusHub in-memory #held bodies before export so target delivers them instead of lost_body", async () => {
    const tag = newId();
    const busNs = requireNs(env.BUS_HUB, "BUS_HUB");
    const srcStub = busNs.get(busNs.idFromName(`bus:held-src:${tag}`));
    const dstStub = busNs.get(busNs.idFromName(`bus:held-dst:${tag}`));

    const connectHub = async (hub: DurableObjectStub<BusHub>, mId: string) => {
      const res = await hub.fetch(`https://hub.internal${CONNECT_DO_PATH}`, {
        headers: {
          Upgrade: "websocket",
          [MACHINE_ID_HEADER]: mId,
          [MACHINE_LABEL_HEADER]: "test-box",
          [AUTHZ_AT_HEADER]: String(Date.now()),
        },
      });
      expect(res.status).toBe(101);
      const ws = res.webSocket as WebSocket;
      ws.accept();
      trackSocket(ws);
      const queue: ServerFrame[] = [];
      const waiters: Array<(f: ServerFrame) => void> = [];
      ws.addEventListener("message", (ev) => {
        if (typeof ev.data !== "string") return;
        const decoded = decodeServerFrame(ev.data);
        if (!decoded.ok) return;
        const f = decoded.frame;
        const w = waiters.shift();
        if (w) w(f);
        else queue.push(f);
      });
      const nextOf = async <T extends ServerFrame["type"]>(
        type: T,
      ): Promise<Extract<ServerFrame, { type: T }>> => {
        for (;;) {
          const f =
            queue.shift() ??
            (await new Promise<ServerFrame>((resolve) =>
              waiters.push(resolve),
            ));
          if (f.type === type) return f as Extract<ServerFrame, { type: T }>;
        }
      };
      const sendFrame = (f: ClientFrame) => ws.send(encodeFrame(f));
      sendFrame(hello(`h-${mId}`));
      await nextOf("hello_ok");
      return { ws, sendFrame, nextOf };
    };

    const mId = newId();
    const srcConn = await connectHub(srcStub, mId);
    const ns = `ns-${tag.slice(0, 6).toLowerCase()}`;
    srcConn.sendFrame(up("u1", "a", "alice", ns));
    await srcConn.nextOf("agent_ok");
    srcConn.sendFrame(up("u2", "b", "bob", ns));
    await srcConn.nextOf("agent_ok");

    // Send a message to live bob and deliberately do NOT ack it: body stays in #held.
    srcConn.sendFrame({
      v: 1,
      id: "s1",
      type: "send",
      from_ref: "a",
      to_name: "bob",
      body: "held-body-must-survive-copy",
    });
    const deliveredOnSrc = await srcConn.nextOf("deliver");
    expect(deliveredOnSrc.body).toBe("held-body-must-survive-copy");

    // Confirm body is in #held with held_at set and zero rows in mail before export.
    await runInDurableObject(srcStub, async (_i, state) => {
      const mailCount = state.storage.sql
        .exec<{ n: number }>("SELECT count(*) AS n FROM mail")
        .one().n;
      expect(mailCount).toBe(0);
      const heldRows = state.storage.sql
        .exec<{ held_at: number | null }>(
          "SELECT held_at FROM receipts WHERE id = ?",
          deliveredOnSrc.msg_id,
        )
        .toArray();
      expect(heldRows[0]?.held_at).not.toBeNull();
    });

    await copyDoObject(
      srcStub as unknown as DoCopyableStub,
      dstStub as unknown as DoCopyableStub,
    );
    srcConn.ws.close(1000, "cut");

    // Target holds the body in mail with held_at cleared.
    await runInDurableObject(dstStub, async (_i, state) => {
      const mailRow = state.storage.sql
        .exec<{ body: string }>(
          "SELECT body FROM mail WHERE id = ?",
          deliveredOnSrc.msg_id,
        )
        .toArray();
      expect(mailRow[0]?.body).toBe("held-body-must-survive-copy");
      const receipt = state.storage.sql
        .exec<{ held_at: number | null; state: string }>(
          "SELECT held_at, state FROM receipts WHERE id = ?",
          deliveredOnSrc.msg_id,
        )
        .toArray();
      expect(receipt[0]).toEqual({ held_at: null, state: "pending" });
    });

    // Reconnecting bob to target delivers the unacked body from target (not lost_body).
    const dstConn = await connectHub(dstStub, mId);
    dstConn.sendFrame(up("u2-dst", "b", "bob", ns));
    await dstConn.nextOf("agent_ok");
    const deliveredOnDst = await dstConn.nextOf("deliver");
    expect(deliveredOnDst.msg_id).toBe(deliveredOnSrc.msg_id);
    expect(deliveredOnDst.body).toBe("held-body-must-survive-copy");
    dstConn.ws.close(1000, "done");
  });
});

/** The fingerprint an object holds now, as the do-copy inspect reads it. */
async function fingerprintNow(stub: unknown): Promise<string | undefined> {
  const res = await (stub as DoCopyableStub).exportStorage({
    metaOnly: true,
    withFingerprint: true,
  });
  if (res.kind !== "meta") throw new Error(`unexpected kind ${res.kind}`);
  return res.meta.fingerprint;
}

describe("copy-time fingerprint check", () => {
  it("verifies a copy at import and shows a source written after its copy as changed since the copy", async () => {
    const tag = newId();
    const srcStub = env.ARTIFACT_RUNTIME.get(
      env.ARTIFACT_RUNTIME.idFromName(`fp-src-write:${tag}`),
    );
    const dstStub = env.ARTIFACT_RUNTIME.get(
      env.ARTIFACT_RUNTIME.idFromName(`fp-dst-write:${tag}`),
    );
    const srcRt = srcStub as unknown as RuntimeStub;
    await srcRt.set("notes", "n1", { title: "before" }, "u:owner");

    const summary = await copyDoObject(
      srcStub as unknown as DoCopyableStub,
      dstStub as unknown as DoCopyableStub,
    );
    expect(summary.verified).toBe(true);
    expect(summary.targetFingerprint).toBe(summary.sourceFingerprint);

    await srcRt.set(
      "notes",
      "n2",
      { title: "written after the copy" },
      "u:owner",
    );

    const sourceNow = await fingerprintNow(srcStub);
    expect(sourceNow).not.toBe(summary.sourceFingerprint);
    expect(await fingerprintNow(dstStub)).toBe(summary.targetFingerprint);
  });

  it("verifies a copy at import before the target's restored alarm runs, and shows the target changed after it runs", async () => {
    const tag = newId();
    const busNs = requireNs(env.BUS_HUB, "BUS_HUB");
    const srcStub = busNs.get(busNs.idFromName(`bus:fp-src-alarm:${tag}`));
    const dstStub = busNs.get(busNs.idFromName(`bus:fp-dst-alarm:${tag}`));
    const alarmAt = Date.now() + 3_600_000;

    await srcStub.putRole("default", "reviewer", null);
    await runInDurableObject(srcStub, async (_instance, state) => {
      await state.storage.setAlarm(alarmAt);
    });

    const summary = await copyDoObject(
      srcStub as unknown as DoCopyableStub,
      dstStub as unknown as DoCopyableStub,
    );
    expect(summary.verified).toBe(true);
    expect(summary.alarm).toBe(alarmAt);
    expect(await fingerprintNow(dstStub)).toBe(summary.targetFingerprint);

    // The restored alarm runs on the target alone and leaves no alarm set.
    expect(await runDurableObjectAlarm(dstStub)).toBe(true);
    const targetNow = await fingerprintNow(dstStub);
    expect(targetNow).not.toBe(summary.targetFingerprint);
    expect(await fingerprintNow(srcStub)).toBe(summary.sourceFingerprint);
  });

  it("verifies a copy into a target whose code migrates an older schema, and migrates the copy after the check", async () => {
    const tag = newId();
    const busNs = requireNs(env.BUS_HUB, "BUS_HUB");
    const srcStub = busNs.get(busNs.idFromName(`bus:fp-src-skew:${tag}`));
    const dstStub = busNs.get(busNs.idFromName(`bus:fp-dst-skew:${tag}`));
    await srcStub.putRole("default", "reviewer", null);
    // The source runs older code: its schema lacks a table the target's
    // HUB_SCHEMA creates.
    await runInDurableObject(srcStub, async (_instance, state) => {
      state.storage.sql.exec("drop table notice_withdrawals");
    });

    const summary = await copyDoObject(
      srcStub as unknown as DoCopyableStub,
      dstStub as unknown as DoCopyableStub,
    );
    expect(summary.verified).toBe(true);
    expect(summary.targetFingerprint).toBe(summary.sourceFingerprint);

    // The target's import hook migrated the copy once the check was read.
    const tables = await runInDurableObject(dstStub, async (_i, state) =>
      state.storage.sql
        .exec<{ name: string }>(
          "select name from sqlite_master where type = 'table' and name = 'notice_withdrawals'",
        )
        .toArray(),
    );
    expect(tables).toEqual([{ name: "notice_withdrawals" }]);
    expect(await fingerprintNow(dstStub)).not.toBe(summary.targetFingerprint);
  });

  it("does not verify a copy whose import wrote other rows than the snapshot holds", async () => {
    const tag = newId();
    const srcStub = env.ARTIFACT_RUNTIME.get(
      env.ARTIFACT_RUNTIME.idFromName(`fp-src-corrupt:${tag}`),
    );
    const dstStub = env.ARTIFACT_RUNTIME.get(
      env.ARTIFACT_RUNTIME.idFromName(`fp-dst-corrupt:${tag}`),
    );
    const srcRt = srcStub as unknown as RuntimeStub;
    await srcRt.set("notes", "n1", { title: "kept" }, "u:owner");
    await srcRt.set("notes", "n2", { title: "dropped on import" }, "u:owner");

    const realTarget = dstStub as unknown as DoCopyableStub;
    // A target whose import loses the last row of each table it is sent.
    const corruptingTarget: DoCopyableStub = {
      closeSocketsForCopy: () => realTarget.closeSocketsForCopy(),
      resumeAfterCopy: () => realTarget.resumeAfterCopy(),
      exportStorage: (opts) => realTarget.exportStorage(opts),
      importStorage: (op) =>
        realTarget.importStorage(
          op.kind === "full"
            ? {
                ...op,
                items: op.items.map((item) =>
                  item.kind === "rows" && item.rows.length > 1
                    ? { ...item, rows: item.rows.slice(0, -1) }
                    : item,
                ),
              }
            : op,
        ),
    };

    const summary = await copyDoObject(
      srcStub as unknown as DoCopyableStub,
      corruptingTarget,
    );
    expect(summary.verified).toBe(false);
    expect(summary.sourceFingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(summary.targetFingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(summary.targetFingerprint).not.toBe(summary.sourceFingerprint);
    // #1244: the mismatch names the table whose rows the import lost.
    const rowDiffs = summary.differences.filter((d) =>
      /^table \S+ rows \d+ != \d+$/.test(d),
    );
    expect(rowDiffs.length).toBeGreaterThan(0);
    for (const d of rowDiffs) {
      const [, sent, kept] = /rows (\d+) != (\d+)$/.exec(d) ?? [];
      expect(Number(kept)).toBe(Number(sent) - 1);
    }
  });

  it("names a KV entry the import lost, and finds the KV it kept read back alike", async () => {
    const tag = newId();
    const busNs = requireNs(env.BUS_HUB, "BUS_HUB");
    const srcStub = busNs.get(busNs.idFromName(`bus:kv-src:${tag}`));
    const dstStub = busNs.get(busNs.idFromName(`bus:kv-dst:${tag}`));
    await runInDurableObject(srcStub, async (_i, state) => {
      await state.storage.put({
        observedRelease: "0.318.1",
        lagDeadlines: [
          { version: "0.318.1", previous: "0.317.0", since: 1795000000000 },
        ],
        releaseOffers: { version: "0.318.1", after: "" },
      });
    });
    const realTarget = dstStub as unknown as DoCopyableStub;
    // A target whose import loses the last KV entry it is sent.
    const droppingTarget: DoCopyableStub = {
      closeSocketsForCopy: () => realTarget.closeSocketsForCopy(),
      resumeAfterCopy: () => realTarget.resumeAfterCopy(),
      exportStorage: (opts) => realTarget.exportStorage(opts),
      importStorage: (op) =>
        realTarget.importStorage(
          op.kind === "full"
            ? {
                ...op,
                items: op.items.map((item) =>
                  item.kind === "kv"
                    ? { ...item, entries: item.entries.slice(0, -1) }
                    : item,
                ),
              }
            : op,
        ),
    };

    const summary = await copyDoObject(
      srcStub as unknown as DoCopyableStub,
      droppingTarget,
    );
    expect(summary.verified).toBe(false);
    expect(summary.differences).toContain("kvCount 3 != 2");
    expect(summary.differences).toContain("kv values: all 2 read back alike");
    expect(summary.differences.some((d) => d.startsWith("table "))).toBe(false);
    // #1244: the full import's steps, KV first, each with its schema counts.
    const steps = summary.differences.filter((d) => d.startsWith("after "));
    expect(steps.map((d) => d.split(" tables=")[0])).toEqual([
      "after deleteAll",
      "after kv",
      "after tables",
      "after rows",
      "after finish",
    ]);
    expect(steps[0]).toBe("after deleteAll tables=0 indexes=0 triggers=0");
    expect(steps[1]).toBe("after kv tables=0 indexes=0 triggers=0");
    const tablesAt = (d: string) => Number(/tables=(\d+)/.exec(d)?.[1]);
    expect(tablesAt(steps[2] ?? "")).toBeGreaterThan(0);
    expect(tablesAt(steps[4] ?? "")).toBe(tablesAt(steps[2] ?? ""));

    // The same hub copied whole verifies and names no difference.
    const whole = await copyDoObject(
      srcStub as unknown as DoCopyableStub,
      busNs.get(
        busNs.idFromName(`bus:kv-dst2:${tag}`),
      ) as unknown as DoCopyableStub,
    );
    expect(whole.verified).toBe(true);
    expect(whole.differences).toEqual([]);
  });
});

describe("POST /__oa/do-copy route", () => {
  it("answers uniform 404 when DO_COPY_KEY is unset, short, wrong, or absent", async () => {
    const p = newId();
    const offEnv = copyEnv(p, { DO_COPY_KEY: undefined });
    await same404(
      await post(offEnv, {
        key: KEY,
        body: JSON.stringify({
          action: "inspect",
          side: "local",
          class: "ArtifactRuntime",
          name: "x",
        }),
      }),
      offEnv,
    );

    const shortEnv = copyEnv(p, { DO_COPY_KEY: "s".repeat(31) });
    await same404(
      await post(shortEnv, {
        key: "s".repeat(31),
        body: JSON.stringify({
          action: "inspect",
          side: "local",
          class: "ArtifactRuntime",
          name: "x",
        }),
      }),
      shortEnv,
    );

    const onEnv = copyEnv(p);
    await same404(await post(onEnv, { body: "{}" }), onEnv);
    await same404(
      await post(onEnv, { key: "w".repeat(32), body: "{}" }),
      onEnv,
    );
  });

  it("answers 404 on content host and when rate-limited", async () => {
    const p = newId();
    const onEnv = copyEnv(p);
    const contentRes = await post(onEnv, {
      host: "content.localhost",
      key: KEY,
      body: JSON.stringify({
        action: "inspect",
        side: "local",
        class: "ArtifactRuntime",
        name: "x",
      }),
    });
    expect(contentRes.status).toBe(404);

    const capped = limiter(0);
    const limEnv = copyEnv(p, { RL_HOOKS: capped.RL_ANON });
    await same404(
      await post(limEnv, {
        key: KEY,
        body: JSON.stringify({
          action: "inspect",
          side: "local",
          class: "ArtifactRuntime",
          name: "x",
        }),
      }),
      limEnv,
    );
  });

  it("refuses bad_input and unbound only after the key verifies", async () => {
    const p = newId();
    const onEnv = copyEnv(p);
    const bad = await post(onEnv, {
      key: KEY,
      body: JSON.stringify({ action: "bogus" }),
    });
    expect(bad.status).toBe(404);
    expect(
      ((await bad.json()) as { error: { details: { reason: string } } }).error
        .details.reason,
    ).toBe("bad_input");

    const unboundEnv = copyEnv(p, {
      DO_COPY_SOURCE_ARTIFACT_RUNTIME: undefined,
    });
    const unb = await post(unboundEnv, {
      key: KEY,
      body: JSON.stringify({
        action: "copy",
        class: "ArtifactRuntime",
        names: ["a1"],
      }),
    });
    expect(unb.status).toBe(404);
    expect(
      ((await unb.json()) as { error: { details: { reason: string } } }).error
        .details.reason,
    ).toBe("unbound");
  });

  it("copies via source binding and verifies via inspect on both sides", async () => {
    const p = newId();
    const onEnv = copyEnv(p);
    const srcNs = requireNs(
      onEnv.DO_COPY_SOURCE_ARTIFACT_RUNTIME,
      "DO_COPY_SOURCE_ARTIFACT_RUNTIME",
    );
    const srcRt = srcNs.get(
      srcNs.idFromName("art-42"),
    ) as unknown as RuntimeStub;
    await srcRt.set("items", "i1", { label: "copied" }, "u:owner");

    const copyRes = await post(onEnv, {
      key: KEY,
      body: JSON.stringify({
        action: "copy",
        class: "ArtifactRuntime",
        names: ["art-42", "art-empty"],
      }),
    });
    expect(copyRes.status).toBe(200);
    expect(copyRes.headers.get("cache-control")).toBe("no-store");
    const copyBody = (await copyRes.json()) as {
      class: string;
      results: Array<{ name: string; empty: boolean; rows: number }>;
    };
    expect(copyBody.class).toBe("ArtifactRuntime");
    expect(copyBody.results[0]).toMatchObject({
      name: "art-42",
      empty: false,
      verified: true,
    });
    const copied = copyBody.results[0] as unknown as {
      sourceFingerprint: string;
      targetFingerprint: string;
    };
    expect(copied.sourceFingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(copied.targetFingerprint).toBe(copied.sourceFingerprint);
    expect(copyBody.results[1]).toMatchObject({
      name: "art-empty",
      empty: true,
    });

    const dstRt = onEnv.ARTIFACT_RUNTIME.get(
      onEnv.ARTIFACT_RUNTIME.idFromName("art-42"),
    ) as unknown as RuntimeStub;
    expect((await dstRt.get("items", "i1"))?.data).toEqual({
      label: "copied",
    });

    const srcInspect = await post(onEnv, {
      key: KEY,
      body: JSON.stringify({
        action: "inspect",
        side: "source",
        class: "ArtifactRuntime",
        name: "art-42",
      }),
    });
    const dstInspect = await post(onEnv, {
      key: KEY,
      body: JSON.stringify({
        action: "inspect",
        side: "local",
        class: "ArtifactRuntime",
        name: "art-42",
      }),
    });
    expect(srcInspect.status).toBe(200);
    expect(dstInspect.status).toBe(200);
    const sJson = (await srcInspect.json()) as {
      tableCounts: Record<string, number>;
      kvCount: number;
      alarm: number | null;
    };
    const dJson = (await dstInspect.json()) as {
      tableCounts: Record<string, number>;
      kvCount: number;
      alarm: number | null;
    };
    expect(dJson.tableCounts).toEqual(sJson.tableCounts);
    expect(dJson.kvCount).toBe(sJson.kvCount);
    expect(dJson.alarm).toBe(sJson.alarm);
  });

  it("resumes the hold the socket close started, on the named side, once (#1244)", async () => {
    const p = newId();
    const onEnv = copyEnv(p);
    const name = `bus:hold:${newId()}`;
    const close = await post(onEnv, {
      key: KEY,
      body: JSON.stringify({ action: "close", class: "BusHub", names: [name] }),
    });
    expect(close.status).toBe(200);

    const resume = (side: string) =>
      post(onEnv, {
        key: KEY,
        body: JSON.stringify({
          action: "resume",
          side,
          class: "BusHub",
          names: [name, "bus:hold:none"],
        }),
      });
    const first = await resume("source");
    expect(first.status).toBe(200);
    expect(first.headers.get("cache-control")).toBe("no-store");
    expect(await first.json()).toEqual({
      class: "BusHub",
      side: "source",
      results: [
        { name, resumed: true },
        { name: "bus:hold:none", resumed: false },
      ],
    });
    const again = await resume("source");
    expect(await again.json()).toMatchObject({
      results: [
        { name, resumed: false },
        { name: "bus:hold:none", resumed: false },
      ],
    });
    // The local side of the same name never held.
    expect(await (await resume("local")).json()).toMatchObject({
      side: "local",
      results: [{ name, resumed: false }, { resumed: false }],
    });

    const unboundEnv = copyEnv(p, { DO_COPY_SOURCE_BUS_HUB: undefined });
    const unb = await post(unboundEnv, {
      key: KEY,
      body: JSON.stringify({
        action: "resume",
        side: "source",
        class: "BusHub",
        names: [name],
      }),
    });
    expect(unb.status).not.toBe(200);
  });

  it("closes every WebSocket of the named source objects with 1012 and counts them", async () => {
    const p = newId();
    const onEnv = copyEnv(p);
    const srcBus = requireNs(
      onEnv.DO_COPY_SOURCE_BUS_HUB,
      "DO_COPY_SOURCE_BUS_HUB",
    );
    const name = `bus:close:${newId()}`;
    const hub = srcBus.get(srcBus.idFromName(name));
    const res = await hub.fetch(`https://hub.internal${CONNECT_DO_PATH}`, {
      headers: {
        Upgrade: "websocket",
        [MACHINE_ID_HEADER]: newId(),
        [MACHINE_LABEL_HEADER]: "test-box",
        [AUTHZ_AT_HEADER]: String(Date.now()),
      },
    });
    expect(res.status).toBe(101);
    const ws = res.webSocket as WebSocket;
    ws.accept();
    trackSocket(ws);
    const closedWith = new Promise<number>((r) =>
      ws.addEventListener("close", (e) => r((e as CloseEvent).code), {
        once: true,
      }),
    );

    const closeRes = await post(onEnv, {
      key: KEY,
      body: JSON.stringify({
        action: "close",
        class: "BusHub",
        names: [name, "bus:close:none"],
      }),
    });
    expect(closeRes.status).toBe(200);
    expect(closeRes.headers.get("cache-control")).toBe("no-store");
    expect(await closeRes.json()).toEqual({
      class: "BusHub",
      results: [
        { name, closed: 1 },
        { name: "bus:close:none", closed: 0 },
      ],
    });
    expect(await closedWith).toBe(1012);

    const unboundEnv = copyEnv(p, { DO_COPY_SOURCE_BUS_HUB: undefined });
    const unb = await post(unboundEnv, {
      key: KEY,
      body: JSON.stringify({ action: "close", class: "BusHub", names: [name] }),
    });
    expect(unb.status).toBe(404);
    expect(
      ((await unb.json()) as { error: { details: { reason: string } } }).error
        .details.reason,
    ).toBe("unbound");
  });
});

describe("POST /__oa/do-copy secrets (#1244 resolved issue 8)", () => {
  const SEAL_TEXT = new TextEncoder().encode(SEAL_INFO);
  const SESSION = env.SESSION_SECRET;
  const CONTENT = env.CONTENT_SIGNING_KEY;

  async function recipient() {
    const pair = (await crypto.subtle.generateKey(
      { name: "ECDH", namedCurve: "P-256" },
      true,
      ["deriveBits"],
    )) as CryptoKeyPair;
    const jwk = (await crypto.subtle.exportKey(
      "jwk",
      pair.publicKey,
    )) as JsonWebKey;
    return {
      privateKey: pair.privateKey,
      publicKey: { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y },
    };
  }

  async function open(privateKey: CryptoKey, sealed: SealedSecrets) {
    const epk = await importRecipient(sealed.epk);
    const key = await sealKey(privateKey, epk);
    const b = (s: string) => b64urlDecode(s) as Uint8Array<ArrayBuffer>;
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: b(sealed.iv), additionalData: SEAL_TEXT },
      key,
      b(sealed.ct),
    );
    return JSON.parse(new TextDecoder().decode(plain)) as Record<
      string,
      string
    >;
  }

  it("answers the source Worker's carried secrets sealed to the caller's key, and logs no value", async () => {
    const onEnv = copyEnv(newId());
    const r = await recipient();
    const lines: string[] = [];
    const spies = (["log", "info", "warn", "error"] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation((...args: unknown[]) => {
        lines.push(args.map((a) => JSON.stringify(a) ?? String(a)).join(" "));
      }),
    );
    let res: Response;
    try {
      res = await post(onEnv, {
        key: KEY,
        body: JSON.stringify({ action: "secrets", publicKey: r.publicKey }),
      });
    } finally {
      for (const s of spies) s.mockRestore();
    }
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const text = await res.text();
    expect(text).not.toContain(SESSION);
    expect(text).not.toContain(CONTENT);
    const { sealed } = JSON.parse(text) as { sealed: SealedSecrets };
    // The source object reads its own env: the test Worker's.
    expect(await open(r.privateKey, sealed)).toEqual({
      SESSION_SECRET: SESSION,
      CONTENT_SIGNING_KEY: CONTENT,
    });
    expect(lines.some((l) => l.includes("do_copy.secrets"))).toBe(true);
    const logged = lines.join("\n");
    expect(logged).not.toContain(SESSION);
    expect(logged).not.toContain(CONTENT);
  });

  it("answers the same uniform 404 without DO_COPY_KEY, with a wrong key, or with no key", async () => {
    const r = await recipient();
    const body = JSON.stringify({ action: "secrets", publicKey: r.publicKey });
    const offEnv = copyEnv(newId(), { DO_COPY_KEY: undefined });
    await same404(await post(offEnv, { key: KEY, body }), offEnv);
    const onEnv = copyEnv(newId());
    await same404(await post(onEnv, { key: "w".repeat(32), body }), onEnv);
    await same404(await post(onEnv, { body }), onEnv);
  });

  it("refuses a public key that is no P-256 point, and an unbound source", async () => {
    const onEnv = copyEnv(newId());
    const bad = await post(onEnv, {
      key: KEY,
      body: JSON.stringify({
        action: "secrets",
        publicKey: { kty: "EC", crv: "P-384", x: "a", y: "b" },
      }),
    });
    expect(bad.status).toBe(404);
    expect(
      ((await bad.json()) as { error: { details: { reason: string } } }).error
        .details.reason,
    ).toBe("bad_input");

    const r = await recipient();
    const unboundEnv = copyEnv(newId(), {
      DO_COPY_SOURCE_USER_PRESENCE: undefined,
    });
    const unb = await post(unboundEnv, {
      key: KEY,
      body: JSON.stringify({ action: "secrets", publicKey: r.publicKey }),
    });
    expect(unb.status).toBe(404);
    expect(
      ((await unb.json()) as { error: { details: { reason: string } } }).error
        .details.reason,
    ).toBe("unbound");
  });
});
