import { z } from "zod";
import { authConfig } from "../auth/config.js";
import type { Env } from "../env.js";
import { ApiError, toErrorResponse } from "../http/errors.js";
import { logInfo } from "../log.js";
import type { AppType } from "../routes/index.js";
import { sameKey } from "../util/crypto.js";
import {
  copyDoObject,
  type DoCopyableStub,
  DoCopyConflictError,
  MAX_CHUNK_BYTES,
  MIN_CHUNK_BYTES,
} from "./do-snapshot.js";
import { RecipientKeySchema } from "./secret-carry.js";

// POST /__oa/do-copy: copies named Durable Objects from this Worker's
// cross-Worker script_name bindings (DO_COPY_SOURCE_*) into its own namespaces
// under the same name, or inspects metadata counts/alarms on either side. Each
// copied object's result carries the fingerprint of the source snapshot it
// copied and the fingerprint the target's import computed, and `verified`.
// `close` (#1244) closes every WebSocket of the named source objects and
// answers how many each closed. `secrets` (#1244 resolved issue 8) answers the
// source Worker's carried secrets sealed to the caller's one-run public key
// (runtime/secret-carry.ts), read by a source object from its own env.
// Off (uniform 404) unless a 32+ char DO_COPY_KEY secret is set.
// Wrong/absent key spends RL_ANON (30/min); verified key spends RL_HOOKS
// (600/min, falling back to RL_ANON). Never logs or returns row contents.

export const DO_COPY_PATH = "/__oa/do-copy";
/** The source UserPresence object that seals the carried secrets; it stores nothing. */
export const SECRET_CARRY_OBJECT = "oa:secret-carry";

export const DO_COPY_CLASSES = [
  "ArtifactRuntime",
  "BusHub",
  "DocRoom",
  "DirectorySync",
  "UserPresence",
] as const;

export type DoCopyClass = (typeof DO_COPY_CLASSES)[number];
export type DoCopyRefusal = "bad_input" | "unbound";

const MIN_KEY = 32;
const MAX_BATCH = 25;
const MAX_NAME_LEN = 256;

const ClassSchema = z.enum(DO_COPY_CLASSES);
const NameSchema = z.string().min(1).max(MAX_NAME_LEN);

const CopyInputSchema = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("copy"),
    class: ClassSchema,
    names: z.array(NameSchema).min(1).max(MAX_BATCH),
    clearIfEmpty: z.boolean().optional(),
    maxChunkBytes: z
      .number()
      .int()
      .min(MIN_CHUNK_BYTES)
      .max(MAX_CHUNK_BYTES)
      .optional(),
  }),
  z.strictObject({
    action: z.literal("close"),
    class: ClassSchema,
    names: z.array(NameSchema).min(1).max(MAX_BATCH),
  }),
  z.strictObject({
    action: z.literal("resume"),
    side: z.enum(["local", "source"]),
    class: ClassSchema,
    names: z.array(NameSchema).min(1).max(MAX_BATCH),
  }),
  z.strictObject({
    action: z.literal("secrets"),
    publicKey: RecipientKeySchema,
  }),
  z.strictObject({
    action: z.literal("inspect"),
    side: z.enum(["local", "source"]),
    class: ClassSchema,
    name: NameSchema,
    fingerprint: z.boolean().optional(),
  }),
]);

type DoCopyEnv = Pick<Env, "DO_COPY_KEY">;

export function doCopyOn(env: DoCopyEnv): boolean {
  return (
    typeof env.DO_COPY_KEY === "string" && env.DO_COPY_KEY.length >= MIN_KEY
  );
}

const notFound = () => toErrorResponse(new ApiError("not_found", "Not found"));
const refused = (reason: DoCopyRefusal) =>
  toErrorResponse(new ApiError("not_found", "Not found", { reason }));
const log = (
  outcome: string,
  meta: Record<string, string | number | boolean | null> = {},
) => logInfo(`do_copy.${outcome}`, meta);
const BEARER = /^\s*Bearer\s+(\S+)\s*$/i;

async function bodyOf(req: Request): Promise<unknown> {
  const text = await req.text().catch(() => "");
  if (text.trim() === "") return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

type AnyDoNamespace = DurableObjectNamespace<never>;

function localNamespace(
  env: Env,
  cls: DoCopyClass,
): AnyDoNamespace | undefined {
  switch (cls) {
    case "ArtifactRuntime":
      return env.ARTIFACT_RUNTIME as unknown as AnyDoNamespace;
    case "BusHub":
      return env.BUS_HUB as unknown as AnyDoNamespace | undefined;
    case "DocRoom":
      return env.DOC_ROOM as unknown as AnyDoNamespace | undefined;
    case "DirectorySync":
      return env.DIRECTORY_SYNC as unknown as AnyDoNamespace | undefined;
    case "UserPresence":
      return env.USER_PRESENCE as unknown as AnyDoNamespace | undefined;
  }
}

function sourceNamespace(
  env: Env,
  cls: DoCopyClass,
): AnyDoNamespace | undefined {
  switch (cls) {
    case "ArtifactRuntime":
      return env.DO_COPY_SOURCE_ARTIFACT_RUNTIME as unknown as
        | AnyDoNamespace
        | undefined;
    case "BusHub":
      return env.DO_COPY_SOURCE_BUS_HUB as unknown as
        | AnyDoNamespace
        | undefined;
    case "DocRoom":
      return env.DO_COPY_SOURCE_DOC_ROOM as unknown as
        | AnyDoNamespace
        | undefined;
    case "DirectorySync":
      return env.DO_COPY_SOURCE_DIRECTORY_SYNC as unknown as
        | AnyDoNamespace
        | undefined;
    case "UserPresence":
      return env.DO_COPY_SOURCE_USER_PRESENCE as unknown as
        | AnyDoNamespace
        | undefined;
  }
}

function stubOf(ns: AnyDoNamespace, name: string): DoCopyableStub {
  return ns.get(ns.idFromName(name)) as unknown as DoCopyableStub;
}

/** Registered always; answers 404 like any unknown route unless doCopyOn. */
export function mountDoCopy(app: AppType): void {
  app.post(DO_COPY_PATH, async (c) => {
    const env = c.env;
    if (!doCopyOn(env)) return notFound();
    const anon = env.RL_ANON;
    if (!anon) return notFound();
    const ip = c.req.header("cf-connecting-ip") ?? "";
    const given = BEARER.exec(c.req.header("authorization") ?? "")?.[1] ?? "";
    const keyed = await sameKey(given, env.DO_COPY_KEY as string);
    const limiter = keyed ? (env.RL_HOOKS ?? anon) : anon;
    const rlKey = `do-copy:${authConfig(env).installKey}:${ip}`;
    if (!(await limiter.limit({ key: rlKey })).success) {
      log("limited");
      return notFound();
    }
    if (!keyed) {
      log("denied");
      return notFound();
    }
    const parsed = CopyInputSchema.safeParse(await bodyOf(c.req.raw));
    if (!parsed.success) {
      log("refused", { reason: "bad_input" });
      return refused("bad_input");
    }
    const req = parsed.data;
    if (req.action === "secrets") {
      const ns = env.DO_COPY_SOURCE_USER_PRESENCE;
      if (!ns) {
        log("refused", { reason: "unbound", class: "UserPresence" });
        return refused("unbound");
      }
      const sealed = await ns
        .get(ns.idFromName(SECRET_CARRY_OBJECT))
        .sealSecretsForCopy(req.publicKey);
      log("secrets");
      c.header("cache-control", "no-store");
      return c.json({ sealed });
    }
    if (req.action === "inspect") {
      const ns =
        req.side === "source"
          ? sourceNamespace(env, req.class)
          : localNamespace(env, req.class);
      if (!ns) {
        log("refused", { reason: "unbound", class: req.class });
        return refused("unbound");
      }
      const res = await stubOf(ns, req.name).exportStorage({
        metaOnly: true,
        withFingerprint: req.fingerprint,
      });
      if (res.kind !== "meta") {
        throw new Error(`unexpected inspect result kind: ${res.kind}`);
      }
      const tableCounts = Object.fromEntries(
        res.meta.tables.map((t) => [t.name, t.rowCount]),
      );
      log("inspect", {
        class: req.class,
        side: req.side,
        empty: res.meta.empty,
        tables: res.meta.tables.length,
        kvEntries: res.meta.kvCount,
      });
      c.header("cache-control", "no-store");
      return c.json({
        class: req.class,
        side: req.side,
        name: req.name,
        empty: res.meta.empty,
        databaseSize: res.meta.databaseSize,
        tableCounts,
        kvCount: res.meta.kvCount,
        alarm: res.meta.alarm,
        ...(res.meta.fingerprint ? { fingerprint: res.meta.fingerprint } : {}),
      });
    }

    if (req.action === "close") {
      const ns = sourceNamespace(env, req.class);
      if (!ns) {
        log("refused", { reason: "unbound", class: req.class });
        return refused("unbound");
      }
      const results = [];
      let closed = 0;
      for (const name of req.names) {
        const n = await stubOf(ns, name).closeSocketsForCopy();
        closed += n;
        results.push({ name, closed: n });
      }
      log("close", {
        class: req.class,
        count: req.names.length,
        closed,
      });
      c.header("cache-control", "no-store");
      return c.json({ class: req.class, results });
    }

    if (req.action === "resume") {
      const ns =
        req.side === "source"
          ? sourceNamespace(env, req.class)
          : localNamespace(env, req.class);
      if (!ns) {
        log("refused", { reason: "unbound", class: req.class });
        return refused("unbound");
      }
      const results = [];
      let resumed = 0;
      for (const name of req.names) {
        const held = await stubOf(ns, name).resumeAfterCopy();
        if (held) resumed += 1;
        results.push({ name, resumed: held });
      }
      log("resume", {
        class: req.class,
        side: req.side,
        count: req.names.length,
        resumed,
      });
      c.header("cache-control", "no-store");
      return c.json({ class: req.class, side: req.side, results });
    }

    const srcNs = sourceNamespace(env, req.class);
    const dstNs = localNamespace(env, req.class);
    if (!srcNs || !dstNs) {
      log("refused", { reason: "unbound", class: req.class });
      return refused("unbound");
    }
    const results = [];
    let totalRows = 0;
    let totalKv = 0;
    let nonEmpty = 0;
    let mismatched = 0;
    for (const name of req.names) {
      let summary: Awaited<ReturnType<typeof copyDoObject>>;
      try {
        summary = await copyDoObject(stubOf(srcNs, name), stubOf(dstNs, name), {
          clearIfEmpty: req.clearIfEmpty,
          maxChunkBytes: req.maxChunkBytes,
        });
      } catch (err) {
        if (err instanceof DoCopyConflictError) {
          log("conflict", { class: req.class });
          c.header("cache-control", "no-store");
          return toErrorResponse(
            new ApiError("conflict", "Source changed during copy; retry"),
          );
        }
        throw err;
      }
      if (!summary.empty) nonEmpty += 1;
      if (summary.targetFingerprint !== null && !summary.verified)
        mismatched += 1;
      totalRows += summary.rows;
      totalKv += summary.kvEntries;
      results.push({ name, ...summary });
    }
    log("ok", {
      class: req.class,
      count: req.names.length,
      nonEmpty,
      mismatched,
      rows: totalRows,
      kvEntries: totalKv,
    });
    c.header("cache-control", "no-store");
    return c.json({ class: req.class, results });
  });
}
