// Generic SQLite + KV + alarm storage export/import for Durable Objects.
// Shared by ArtifactRuntime, BusHub, DocRoom, DirectorySync and UserPresence.

import { createHash, type Hash } from "node:crypto";

export const DO_SNAPSHOT_VERSION = 1 as const;
export const DEFAULT_MAX_CHUNK_BYTES = 1024 * 1024;
export const MIN_CHUNK_BYTES = 16 * 1024;
export const MAX_CHUNK_BYTES = 4 * 1024 * 1024;

const SQL_BATCH_ROWS = 256;
const KV_BATCH_SIZE = 128;
const ROWID_ALIAS = "__oa_rowid__";

export class DoCopyConflictError extends Error {
  constructor(message = "source changed during multi-chunk copy") {
    super(message);
    this.name = "DoCopyConflictError";
  }
}

export interface DoTableSchema {
  name: string;
  sql: string;
  columns: string[];
  /** Primary key columns in PK order (used for deterministic WITHOUT ROWID ordering). */
  pkColumns: string[];
  /** Hidden _rowid_ column is prepended to each exported row tuple. */
  includeHiddenRowid: boolean;
  /** Column used for keyset pagination ("_rowid_", INTEGER PK, or null for WITHOUT ROWID). */
  rowidCol: string | null;
  rowCount: number;
}

export interface DoStorageMeta {
  version: typeof DO_SNAPSHOT_VERSION;
  empty: boolean;
  databaseSize: number;
  tables: DoTableSchema[];
  indexes: string[];
  triggers: string[];
  sequences: Array<{ name: string; seq: number }>;
  kvCount: number;
  alarm: number | null;
  /** Deterministic SHA-256 digest of DDL, rows, sequences, KV entries and alarm when requested. */
  fingerprint?: string;
}

export type DoExportCursor =
  | { phase: "table"; tableIndex: number; lastRowid?: number; offset?: number }
  | { phase: "kv"; startAfter?: string };

export interface DoExportOptions {
  cursor?: DoExportCursor;
  maxBytes?: number;
  metaOnly?: boolean;
  withFingerprint?: boolean;
}

export type DoChunkItem =
  | { kind: "rows"; table: string; columns: string[]; rows: unknown[][] }
  | { kind: "kv"; entries: Array<[string, unknown]> };

export type DoExportResult =
  | { kind: "meta"; meta: DoStorageMeta }
  | { kind: "full"; meta: DoStorageMeta; items: DoChunkItem[] }
  | {
      kind: "begin";
      meta: DoStorageMeta;
      items: DoChunkItem[];
      nextCursor: DoExportCursor;
    }
  | {
      kind: "chunk";
      items: DoChunkItem[];
      nextCursor: DoExportCursor | null;
    };

export type DoImportOp =
  | { kind: "full"; meta: DoStorageMeta; items: DoChunkItem[] }
  | { kind: "begin"; meta: DoStorageMeta }
  | { kind: "chunk"; items: DoChunkItem[] }
  | { kind: "finish"; meta: DoStorageMeta };

export interface DoCopyableStub {
  exportStorage(opts?: DoExportOptions): Promise<DoExportResult>;
  /**
   * Closes every WebSocket the object holds (closeAllWebSockets) and
   * resolves to how many it closed.
   */
  closeSocketsForCopy(): Promise<number>;
  /**
   * #1244: ends the hold closeSocketsForCopy started on an object that keeps
   * one; resolves to whether a hold stood.
   */
  resumeAfterCopy(): Promise<boolean>;
  /**
   * Applies one import op. A `full` or `finish` op resolves to the check of
   * the storage it leaves, read in the same call before any alarm it set can
   * run; `begin` and `chunk` resolve to undefined.
   */
  importStorage(op: DoImportOp): Promise<DoImportCheck | undefined>;
}

/**
 * What a `full` or `finish` import reports of the copy as written: its
 * fingerprint and, when that differs from the snapshot's, each part that
 * differs (#1244), so a failed check names its cause. Neither changes what is
 * copied or how the copy is checked.
 */
export interface DoImportCheck {
  fingerprint: string | undefined;
  differences: string[];
}

/** The close code of the cut's socket close: service restart, which a bus daemon and a browser retry. */
export const SOCKET_CLOSE_CODE = 1012;
export const SOCKET_CLOSE_REASON = "moving to another Worker";

/**
 * #1244: the cut closes every WebSocket of each source object after the
 * Custom Domains leave it and before its export, so no socket opened before
 * then writes to the object after its copy. A daemon or a browser reconnects
 * by hostname and reaches the target once the domains move. Returns how many
 * sockets it closed; one already closing is skipped.
 */
export function closeAllWebSockets(
  ctx: Pick<DurableObjectState, "getWebSockets">,
): number {
  let closed = 0;
  for (const ws of ctx.getWebSockets()) {
    try {
      ws.close(SOCKET_CLOSE_CODE, SOCKET_CLOSE_REASON);
      closed += 1;
    } catch {
      // already closing
    }
  }
  return closed;
}

export interface DoCopySummary {
  empty: boolean;
  cleared: boolean;
  tables: number;
  rows: number;
  kvEntries: number;
  chunks: number;
  alarm: number | null;
  databaseSize: number;
  /** Fingerprint of the snapshot the source exported for this copy. */
  sourceFingerprint: string | null;
  /** Fingerprint of the target right after its import; null when nothing was written. */
  targetFingerprint: string | null;
  /** True when the target was written and its fingerprint equals the source snapshot's. */
  verified: boolean;
  /** #1244: when not verified, each part the copy as written holds otherwise than the snapshot. */
  differences: string[];
}

const EMPTY_META: DoStorageMeta = {
  version: DO_SNAPSHOT_VERSION,
  empty: true,
  databaseSize: 0,
  tables: [],
  indexes: [],
  triggers: [],
  sequences: [],
  kvCount: 0,
  alarm: null,
};

const quoteIdent = (name: string): string => `"${name.replaceAll('"', '""')}"`;

function clampMaxBytes(raw?: number): number {
  if (raw === undefined || !Number.isFinite(raw))
    return DEFAULT_MAX_CHUNK_BYTES;
  return Math.max(MIN_CHUNK_BYTES, Math.min(MAX_CHUNK_BYTES, Math.floor(raw)));
}

function normalizeSqlValue(v: unknown): unknown {
  if (v instanceof ArrayBuffer) return new Uint8Array(v);
  return v;
}

function estimateBytes(v: unknown, depth = 0): number {
  if (v === null || v === undefined) return 4;
  if (typeof v === "number" || typeof v === "boolean") return 8;
  if (typeof v === "bigint") return 16;
  if (typeof v === "string") return v.length * 2 + 8;
  if (v instanceof ArrayBuffer) return v.byteLength + 16;
  if (ArrayBuffer.isView(v)) return v.byteLength + 16;
  if (v instanceof Date) return 16;
  if (depth >= 8) return 64;
  if (Array.isArray(v)) {
    let n = 16;
    for (const item of v) n += estimateBytes(item, depth + 1);
    return n;
  }
  if (v instanceof Map) {
    let n = 16;
    for (const [mk, mv] of v)
      n += estimateBytes(mk, depth + 1) + estimateBytes(mv, depth + 1);
    return n;
  }
  if (v instanceof Set) {
    let n = 16;
    for (const item of v) n += estimateBytes(item, depth + 1);
    return n;
  }
  if (typeof v === "object") {
    let n = 16;
    for (const [k, val] of Object.entries(v as Record<string, unknown>))
      n += k.length * 2 + estimateBytes(val, depth + 1);
    return n;
  }
  return 16;
}

function hashValue(hash: Hash, v: unknown): void {
  if (v === null) {
    hash.update("N;");
    return;
  }
  if (v === undefined) {
    hash.update("U;");
    return;
  }
  if (typeof v === "boolean") {
    hash.update(v ? "B1;" : "B0;");
    return;
  }
  if (typeof v === "number") {
    hash.update(`D${Object.is(v, -0) ? "-0" : String(v)};`);
    return;
  }
  if (typeof v === "bigint") {
    hash.update(`I${v.toString()};`);
    return;
  }
  if (typeof v === "string") {
    hash.update(`S${v.length}:`);
    hash.update(v);
    hash.update(";");
    return;
  }
  if (v instanceof ArrayBuffer) {
    const view = new Uint8Array(v);
    hash.update(`Y${view.byteLength}:`);
    hash.update(view);
    hash.update(";");
    return;
  }
  if (ArrayBuffer.isView(v)) {
    const view = new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
    hash.update(`Y${view.byteLength}:`);
    hash.update(view);
    hash.update(";");
    return;
  }
  if (v instanceof Date) {
    hash.update(`T${v.getTime()};`);
    return;
  }
  if (Array.isArray(v)) {
    hash.update(`A${v.length}[`);
    for (const item of v) hashValue(hash, item);
    hash.update("];");
    return;
  }
  if (v instanceof Map) {
    hash.update(`M${v.size}{`);
    for (const [mk, mv] of v) {
      hashValue(hash, mk);
      hashValue(hash, mv);
    }
    hash.update("};");
    return;
  }
  if (v instanceof Set) {
    hash.update(`E${v.size}{`);
    for (const item of v) hashValue(hash, item);
    hash.update("};");
    return;
  }
  if (typeof v === "object") {
    const keys = Object.keys(v as Record<string, unknown>).sort();
    hash.update(`O${keys.length}{`);
    for (const k of keys) {
      hashValue(hash, k);
      hashValue(hash, (v as Record<string, unknown>)[k]);
    }
    hash.update("};");
    return;
  }
  hash.update(`X${String(v)};`);
}

function tableHasRowid(sql: SqlStorage, tableName: string): boolean {
  try {
    sql.exec(`SELECT _rowid_ FROM ${quoteIdent(tableName)} LIMIT 0`).toArray();
    return true;
  } catch {
    return false;
  }
}

function orderByClause(t: DoTableSchema): string {
  if (t.rowidCol !== null) {
    const col = t.rowidCol === "_rowid_" ? "_rowid_" : quoteIdent(t.rowidCol);
    return `ORDER BY ${col} ASC`;
  }
  if (t.pkColumns.length > 0) {
    return `ORDER BY ${t.pkColumns.map((c) => `${quoteIdent(c)} ASC`).join(", ")}`;
  }
  return "";
}

function readTableSchemas(
  sql: SqlStorage,
  includeCounts: boolean,
): DoTableSchema[] {
  const rows = sql
    .exec<{ name: string; sql: string }>(
      `SELECT name, sql FROM sqlite_master
       WHERE type = 'table'
         AND sql IS NOT NULL
         AND name NOT LIKE 'sqlite_%'
         AND name NOT LIKE '_cf_%'
       ORDER BY name`,
    )
    .toArray();
  const out: DoTableSchema[] = [];
  for (const row of rows) {
    const info = sql
      .exec<{ name: string; type: string; pk: number }>(
        "SELECT name, type, pk FROM pragma_table_info(?)",
        row.name,
      )
      .toArray();
    const columns = info.map((c) => c.name);
    const pkCols = info.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk);
    const pkColumns = pkCols.map((c) => c.name);
    const hasRowid = tableHasRowid(sql, row.name);
    let includeHiddenRowid = false;
    let rowidCol: string | null = null;
    if (hasRowid) {
      if (
        pkCols.length === 1 &&
        pkCols[0].type.trim().toUpperCase() === "INTEGER"
      ) {
        rowidCol = pkCols[0].name;
      } else if (!columns.some((c) => c.toLowerCase() === "_rowid_")) {
        includeHiddenRowid = true;
        rowidCol = "_rowid_";
      }
    }
    const rowCount = includeCounts
      ? (sql
          .exec<{ n: number }>(
            `SELECT count(*) AS n FROM ${quoteIdent(row.name)}`,
          )
          .toArray()[0]?.n ?? 0)
      : 0;
    out.push({
      name: row.name,
      sql: row.sql,
      columns,
      pkColumns,
      includeHiddenRowid,
      rowidCol,
      rowCount,
    });
  }
  return out;
}

function hasSqliteSequence(sql: SqlStorage): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sqlite_sequence'",
      )
      .toArray().length > 0
  );
}

async function countKvEntries(storage: DurableObjectStorage): Promise<number> {
  let count = 0;
  let startAfter: string | undefined;
  for (;;) {
    const page = await storage.list({
      ...(startAfter !== undefined ? { startAfter } : {}),
      limit: KV_BATCH_SIZE,
    });
    count += page.size;
    if (page.size < KV_BATCH_SIZE) break;
    let lastKey: string | undefined;
    for (const k of page.keys()) lastKey = k;
    if (lastKey === undefined) break;
    startAfter = lastKey;
  }
  return count;
}

async function computeStorageFingerprint(
  storage: DurableObjectStorage,
  meta: DoStorageMeta,
): Promise<string> {
  const hash = createHash("sha256");
  const sql = storage.sql;
  hashValue(hash, meta.version);
  hashValue(hash, meta.alarm);
  hashValue(hash, meta.indexes);
  hashValue(hash, meta.triggers);
  hashValue(hash, meta.sequences);

  for (const t of meta.tables) {
    hashValue(hash, [t.name, t.sql, t.columns, t.includeHiddenRowid]);
    const selectCols = [
      ...(t.includeHiddenRowid
        ? [`_rowid_ AS ${quoteIdent(ROWID_ALIAS)}`]
        : []),
      ...t.columns.map(quoteIdent),
    ].join(", ");
    const order = orderByClause(t);
    const cursor = sql.exec<Record<string, SqlStorageValue>>(
      `SELECT ${selectCols} FROM ${quoteIdent(t.name)}${order ? ` ${order}` : ""}`,
    );
    for (const row of cursor) {
      if (t.includeHiddenRowid) hashValue(hash, Number(row[ROWID_ALIAS]));
      for (const col of t.columns) {
        hashValue(hash, normalizeSqlValue(row[col]));
      }
    }
  }

  let startAfter: string | undefined;
  for (;;) {
    const page = await storage.list({
      ...(startAfter !== undefined ? { startAfter } : {}),
      limit: KV_BATCH_SIZE,
    });
    if (page.size === 0) break;
    for (const [k, v] of page) {
      hashValue(hash, k);
      hashValue(hash, v);
      startAfter = k;
    }
    if (page.size < KV_BATCH_SIZE) break;
  }

  return hash.digest("hex");
}

export async function readStorageMeta(
  storage: DurableObjectStorage,
  withFingerprint = false,
): Promise<DoStorageMeta> {
  const sql = storage.sql;
  const tables = readTableSchemas(sql, true);
  const indexes = sql
    .exec<{ sql: string }>(
      `SELECT sql FROM sqlite_master
       WHERE type = 'index'
         AND sql IS NOT NULL
         AND name NOT LIKE 'sqlite_%'
         AND name NOT LIKE '_cf_%'
       ORDER BY name`,
    )
    .toArray()
    .map((r) => r.sql);
  const triggers = sql
    .exec<{ sql: string }>(
      `SELECT sql FROM sqlite_master
       WHERE type = 'trigger'
         AND sql IS NOT NULL
         AND name NOT LIKE 'sqlite_%'
         AND name NOT LIKE '_cf_%'
       ORDER BY name`,
    )
    .toArray()
    .map((r) => r.sql);
  const sequences = hasSqliteSequence(sql)
    ? sql
        .exec<{ name: string; seq: number }>(
          "SELECT name, seq FROM sqlite_sequence ORDER BY name",
        )
        .toArray()
        .map((r) => ({ name: r.name, seq: Number(r.seq) }))
    : [];
  const kvCount = await countKvEntries(storage);
  const alarm = await storage.getAlarm();
  const totalRows = tables.reduce((sum, t) => sum + t.rowCount, 0);
  const empty = totalRows === 0 && kvCount === 0 && alarm === null;
  const meta: DoStorageMeta = {
    version: DO_SNAPSHOT_VERSION,
    empty,
    databaseSize: sql.databaseSize,
    tables,
    indexes,
    triggers,
    sequences,
    kvCount,
    alarm,
  };
  if (withFingerprint) {
    meta.fingerprint = await computeStorageFingerprint(storage, meta);
  }
  return meta;
}

async function readChunk(
  storage: DurableObjectStorage,
  tables: DoTableSchema[],
  start: DoExportCursor,
  maxBytes: number,
): Promise<{ items: DoChunkItem[]; nextCursor: DoExportCursor | null }> {
  const sql = storage.sql;
  const items: DoChunkItem[] = [];
  let bytes = 0;

  let phase = start.phase;
  let tableIndex = start.phase === "table" ? start.tableIndex : tables.length;
  let lastRowid = start.phase === "table" ? start.lastRowid : undefined;
  let offset = start.phase === "table" ? (start.offset ?? 0) : 0;
  let kvStartAfter = start.phase === "kv" ? start.startAfter : undefined;

  if (phase === "table") {
    while (tableIndex < tables.length) {
      const t = tables[tableIndex];
      const exportCols = t.includeHiddenRowid
        ? ["_rowid_", ...t.columns]
        : t.columns;
      const selectCols = [
        ...(t.includeHiddenRowid
          ? [`_rowid_ AS ${quoteIdent(ROWID_ALIAS)}`]
          : []),
        ...t.columns.map(quoteIdent),
      ].join(", ");
      const order = orderByClause(t);
      const tableRows: unknown[][] = [];

      let tableDone = false;
      while (!tableDone) {
        let fetched: Record<string, SqlStorageValue>[];
        if (t.rowidCol !== null) {
          const orderCol =
            t.rowidCol === "_rowid_" ? "_rowid_" : quoteIdent(t.rowidCol);
          if (lastRowid !== undefined) {
            fetched = sql
              .exec<Record<string, SqlStorageValue>>(
                `SELECT ${selectCols} FROM ${quoteIdent(t.name)} WHERE ${orderCol} > ? ${order} LIMIT ?`,
                lastRowid,
                SQL_BATCH_ROWS,
              )
              .toArray();
          } else {
            fetched = sql
              .exec<Record<string, SqlStorageValue>>(
                `SELECT ${selectCols} FROM ${quoteIdent(t.name)} ${order} LIMIT ?`,
                SQL_BATCH_ROWS,
              )
              .toArray();
          }
        } else {
          fetched = sql
            .exec<Record<string, SqlStorageValue>>(
              `SELECT ${selectCols} FROM ${quoteIdent(t.name)}${order ? ` ${order}` : ""} LIMIT ? OFFSET ?`,
              SQL_BATCH_ROWS,
              offset,
            )
            .toArray();
        }

        if (fetched.length === 0) {
          tableDone = true;
          break;
        }

        for (const row of fetched) {
          const tuple: unknown[] = [];
          let rowKey: number | undefined;
          if (t.includeHiddenRowid) {
            rowKey = Number(row[ROWID_ALIAS]);
            tuple.push(rowKey);
          } else if (t.rowidCol !== null) {
            rowKey = Number(row[t.rowidCol]);
          }
          for (const col of t.columns) tuple.push(normalizeSqlValue(row[col]));

          const rowBytes = estimateBytes(tuple);
          if (bytes > 0 && bytes + rowBytes > maxBytes) {
            if (tableRows.length > 0) {
              items.push({
                kind: "rows",
                table: t.name,
                columns: exportCols,
                rows: tableRows,
              });
            }
            const nextCursor: DoExportCursor =
              t.rowidCol !== null
                ? { phase: "table", tableIndex, lastRowid }
                : { phase: "table", tableIndex, offset };
            return { items, nextCursor };
          }

          tableRows.push(tuple);
          bytes += rowBytes;
          if (t.rowidCol !== null) lastRowid = rowKey;
          else offset += 1;
        }

        if (fetched.length < SQL_BATCH_ROWS) {
          tableDone = true;
        }
      }

      if (tableRows.length > 0) {
        items.push({
          kind: "rows",
          table: t.name,
          columns: exportCols,
          rows: tableRows,
        });
      }
      tableIndex += 1;
      lastRowid = undefined;
      offset = 0;
    }
    phase = "kv";
    kvStartAfter = undefined;
  }

  // Phase: KV entries
  const kvEntries: Array<[string, unknown]> = [];
  for (;;) {
    const page = await storage.list({
      ...(kvStartAfter !== undefined ? { startAfter: kvStartAfter } : {}),
      limit: KV_BATCH_SIZE,
    });
    if (page.size === 0) break;
    for (const [k, v] of page) {
      const entryBytes = k.length * 2 + estimateBytes(v);
      if (bytes > 0 && bytes + entryBytes > maxBytes) {
        if (kvEntries.length > 0)
          items.push({ kind: "kv", entries: kvEntries });
        return {
          items,
          nextCursor: { phase: "kv", startAfter: kvStartAfter },
        };
      }
      kvEntries.push([k, v]);
      bytes += entryBytes;
      kvStartAfter = k;
    }
    if (page.size < KV_BATCH_SIZE) break;
  }

  if (kvEntries.length > 0) items.push({ kind: "kv", entries: kvEntries });
  return { items, nextCursor: null };
}

export async function exportStoragePage(
  storage: DurableObjectStorage,
  opts: DoExportOptions = {},
): Promise<DoExportResult> {
  if (opts.metaOnly) {
    return {
      kind: "meta",
      meta: await readStorageMeta(storage, Boolean(opts.withFingerprint)),
    };
  }
  const maxBytes = clampMaxBytes(opts.maxBytes);
  if (!opts.cursor) {
    const meta = await readStorageMeta(storage, Boolean(opts.withFingerprint));
    if (meta.empty) return { kind: "full", meta, items: [] };
    const { items, nextCursor } = await readChunk(
      storage,
      meta.tables,
      { phase: "table", tableIndex: 0 },
      maxBytes,
    );
    if (nextCursor === null) return { kind: "full", meta, items };
    // Multi-chunk transfer: record the source content fingerprint so the caller
    // can reject the copy if the source mutates before the last chunk finishes.
    if (!meta.fingerprint) {
      meta.fingerprint = await computeStorageFingerprint(storage, meta);
    }
    return { kind: "begin", meta, items, nextCursor };
  }
  const tables = readTableSchemas(storage.sql, false);
  const { items, nextCursor } = await readChunk(
    storage,
    tables,
    opts.cursor,
    maxBytes,
  );
  return { kind: "chunk", items, nextCursor };
}

async function applyChunkItems(
  storage: DurableObjectStorage,
  items: DoChunkItem[],
): Promise<void> {
  applyRowItems(storage, items);
  await applyKvItems(storage, items);
}

/** The tables, indexes and triggers of the object, as `tables=N indexes=N triggers=N` (#1244). */
function schemaCounts(sql: SqlStorage): string {
  const n = (type: string) =>
    Number(
      sql
        .exec<{ n: number }>(
          `SELECT count(*) AS n FROM sqlite_master
           WHERE type = ? AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'`,
          type,
        )
        .one().n,
    );
  return `tables=${n("table")} indexes=${n("index")} triggers=${n("trigger")}`;
}

function applyRowItems(
  storage: DurableObjectStorage,
  items: DoChunkItem[],
): void {
  const rowItems = items.filter(
    (item): item is Extract<DoChunkItem, { kind: "rows" }> =>
      item.kind === "rows",
  );
  if (rowItems.length > 0) {
    storage.transactionSync(() => {
      for (const item of rowItems) {
        if (item.rows.length === 0) continue;
        const cols = item.columns.map(quoteIdent).join(", ");
        const placeholders = item.columns.map(() => "?").join(", ");
        const stmt = `INSERT INTO ${quoteIdent(item.table)} (${cols}) VALUES (${placeholders})`;
        for (const row of item.rows) {
          storage.sql.exec(stmt, ...row);
        }
      }
    });
  }
}

async function applyKvItems(
  storage: DurableObjectStorage,
  items: DoChunkItem[],
): Promise<void> {
  for (const item of items) {
    if (item.kind !== "kv" || item.entries.length === 0) continue;
    for (let i = 0; i < item.entries.length; i += KV_BATCH_SIZE) {
      const slice = item.entries.slice(i, i + KV_BATCH_SIZE);
      await storage.put(Object.fromEntries(slice));
    }
  }
}

// #1244: `empty` means no rows, no KV and no alarm. An object with a schema
// and no data is empty, and its copy still builds that schema, or the check
// finds every table, index and trigger missing. The snapshot of an object with
// no schema holds no tables, indexes, triggers or sequences, so building them
// writes nothing.
function createTables(
  storage: DurableObjectStorage,
  meta: DoStorageMeta,
): void {
  if (meta.tables.length === 0) return;
  storage.transactionSync(() => {
    for (const t of meta.tables) storage.sql.exec(t.sql);
  });
}

/**
 * #1244: the runtime reads back an alarm set at a time already past as the
 * moment it was set, not the time given. The copy's alarm counts as the
 * snapshot's when, and only when, the snapshot's alarm was due by `setAt`
 * (Date.now() right before setAlarm) and the alarm read back lies between
 * `setAt` and `readAt` (Date.now() right after getAlarm): due at once, as on
 * the source. Every other alarm, one still in the future included, is taken
 * as read, so it must equal the snapshot's.
 */
export function alarmAsCopied(
  snapshotAlarm: number | null,
  writtenAlarm: number | null,
  setAt: number | null,
  readAt: number,
): number | null {
  if (
    snapshotAlarm !== null &&
    writtenAlarm !== null &&
    setAt !== null &&
    snapshotAlarm <= setAt &&
    writtenAlarm >= setAt &&
    writtenAlarm <= readAt
  )
    return snapshotAlarm;
  return writtenAlarm;
}

/** Finishes an import; resolves to Date.now() right before its setAlarm, or null when it set none. */
async function finishImport(
  storage: DurableObjectStorage,
  meta: DoStorageMeta,
): Promise<number | null> {
  storage.transactionSync(() => {
    if (meta.sequences.length > 0 && hasSqliteSequence(storage.sql)) {
      for (const s of meta.sequences) {
        storage.sql.exec("DELETE FROM sqlite_sequence WHERE name = ?", s.name);
        storage.sql.exec(
          "INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)",
          s.name,
          s.seq,
        );
      }
    }
    for (const idxSql of meta.indexes) storage.sql.exec(idxSql);
    for (const trgSql of meta.triggers) storage.sql.exec(trgSql);
  });
  if (meta.alarm === null) {
    await storage.deleteAlarm();
    return null;
  }
  const setAt = Date.now();
  await storage.setAlarm(meta.alarm);
  return setAt;
}

/**
 * Reads the fingerprint of the copy as written, then runs the object's import
 * hook. The hook brings the copy to the target's own code, such as a schema
 * migration when the source ran older code, so the check compares the copy
 * with the snapshot before the hook changes it. Every await of the import is a
 * storage operation, so the input gate holds back the object's other events,
 * its restored alarm included, until the call returns: the read is the copy as
 * written, before the object acts on it.
 */
async function checkedThenHooked(
  storage: DurableObjectStorage,
  snapshot: DoStorageMeta,
  items: DoChunkItem[] | null,
  setAt: number | null,
  afterImport?: () => void | Promise<void>,
  steps: string[] = [],
): Promise<DoImportCheck> {
  const read = await readStorageMeta(storage, true);
  const alarm = alarmAsCopied(snapshot.alarm, read.alarm, setAt, Date.now());
  const written =
    alarm === read.alarm
      ? read
      : {
          ...read,
          alarm,
          fingerprint: await computeStorageFingerprint(storage, {
            ...read,
            alarm,
          }),
        };
  const differences =
    snapshot.fingerprint !== undefined &&
    written.fingerprint !== snapshot.fingerprint
      ? [
          ...metaDifferences(snapshot, written),
          ...(items ? await kvDifferences(storage, items) : []),
          ...steps,
        ]
      : [];
  if (afterImport) await afterImport();
  return { fingerprint: written.fingerprint, differences };
}

/**
 * Each part of the snapshot's meta that the copy as written does not hold
 * alike: the snapshot version, the alarm, the KV count, the table set, and per
 * table its DDL, columns, hidden rowid and row count, then the indexes,
 * triggers and sequences. Names tables, never row or KV content.
 */
export function metaDifferences(
  snapshot: DoStorageMeta,
  written: DoStorageMeta,
): string[] {
  const out: string[] = [];
  if (snapshot.version !== written.version)
    out.push(`version ${snapshot.version} != ${written.version}`);
  if (snapshot.alarm !== written.alarm)
    out.push(`alarm ${snapshot.alarm} != ${written.alarm}`);
  if (snapshot.kvCount !== written.kvCount)
    out.push(`kvCount ${snapshot.kvCount} != ${written.kvCount}`);
  const byName = new Map(written.tables.map((t) => [t.name, t]));
  const names = new Set(snapshot.tables.map((t) => t.name));
  for (const t of snapshot.tables) {
    const w = byName.get(t.name);
    if (!w) {
      out.push(`table ${t.name} missing`);
      continue;
    }
    if (t.sql !== w.sql) out.push(`table ${t.name} DDL differs`);
    if (t.columns.join(",") !== w.columns.join(","))
      out.push(`table ${t.name} columns differ`);
    if (t.includeHiddenRowid !== w.includeHiddenRowid)
      out.push(`table ${t.name} hidden rowid differs`);
    if (t.rowCount !== w.rowCount)
      out.push(`table ${t.name} rows ${t.rowCount} != ${w.rowCount}`);
  }
  for (const w of written.tables)
    if (!names.has(w.name)) out.push(`table ${w.name} extra`);
  const listDiff = (label: string, a: string[], b: string[]) => {
    if (a.join("\n") !== b.join("\n"))
      out.push(
        `${label} ${a.length} != ${b.length}${a.length === b.length ? " (text differs)" : ""}`,
      );
  };
  listDiff("indexes", snapshot.indexes, written.indexes);
  listDiff("triggers", snapshot.triggers, written.triggers);
  listDiff(
    "sequences",
    snapshot.sequences.map((q) => `${q.name}=${q.seq}`),
    written.sequences.map((q) => `${q.name}=${q.seq}`),
  );
  if (out.length === 0) out.push("structure and counts equal");
  return out;
}

/**
 * How many KV entries of a single-chunk import read back with another value,
 * or not at all, compared by the fingerprint's own value hash. Counts only,
 * never keys or values.
 */
async function kvDifferences(
  storage: DurableObjectStorage,
  items: DoChunkItem[],
): Promise<string[]> {
  const sent = items.flatMap((i) => (i.kind === "kv" ? i.entries : []));
  if (sent.length === 0) return [];
  let missing = 0;
  let changed = 0;
  for (let i = 0; i < sent.length; i += KV_BATCH_SIZE) {
    const slice = sent.slice(i, i + KV_BATCH_SIZE);
    const back = await storage.get(slice.map(([k]) => k));
    for (const [k, v] of slice) {
      if (!back.has(k)) missing += 1;
      else if (valueHash(back.get(k)) !== valueHash(v)) changed += 1;
    }
  }
  return missing + changed > 0
    ? [
        `kv values: ${changed} read back changed, ${missing} missing of ${sent.length}`,
      ]
    : [`kv values: all ${sent.length} read back alike`];
}

function valueHash(v: unknown): string {
  const hash = createHash("sha256");
  hashValue(hash, v);
  return hash.digest("hex");
}

export async function importStorageOp(
  storage: DurableObjectStorage,
  op: DoImportOp,
  afterImport?: () => void | Promise<void>,
): Promise<DoImportCheck | undefined> {
  if (op.kind === "full") {
    // #1244: the KV entries land before the tables, indexes and triggers, and
    // the schema is built for an empty snapshot too. Each step's schema counts
    // are kept for a check that still mismatches.
    const steps: string[] = [];
    await storage.deleteAlarm();
    await storage.deleteAll();
    steps.push(`after deleteAll ${schemaCounts(storage.sql)}`);
    await applyKvItems(storage, op.items);
    steps.push(`after kv ${schemaCounts(storage.sql)}`);
    createTables(storage, op.meta);
    steps.push(`after tables ${schemaCounts(storage.sql)}`);
    applyRowItems(storage, op.items);
    steps.push(`after rows ${schemaCounts(storage.sql)}`);
    const setAt = await finishImport(storage, op.meta);
    steps.push(`after finish ${schemaCounts(storage.sql)}`);
    return checkedThenHooked(
      storage,
      op.meta,
      op.items,
      setAt,
      afterImport,
      steps,
    );
  }
  if (op.kind === "begin") {
    await storage.deleteAlarm();
    await storage.deleteAll();
    createTables(storage, op.meta);
    return undefined;
  }
  if (op.kind === "chunk") {
    await applyChunkItems(storage, op.items);
    return undefined;
  }
  const setAt = await finishImport(storage, op.meta);
  return checkedThenHooked(storage, op.meta, null, setAt, afterImport);
}

export async function copyDoObject(
  source: DoCopyableStub,
  target: DoCopyableStub,
  opts: { clearIfEmpty?: boolean; maxChunkBytes?: number } = {},
): Promise<DoCopySummary> {
  // The first export carries the fingerprint of the very snapshot it exports,
  // the reference the target's import fingerprint is checked against.
  const first = await source.exportStorage({
    maxBytes: opts.maxChunkBytes,
    withFingerprint: true,
  });
  if (first.kind !== "full" && first.kind !== "begin") {
    throw new Error(`unexpected initial export kind: ${first.kind}`);
  }
  const meta = first.meta;
  const sourceFingerprint = meta.fingerprint ?? null;
  const totalRows = meta.tables.reduce((sum, t) => sum + t.rowCount, 0);
  const checked = (written: DoImportCheck | undefined) => {
    const target = written?.fingerprint ?? null;
    const verified = target !== null && target === sourceFingerprint;
    return {
      sourceFingerprint,
      targetFingerprint: target,
      verified,
      differences: verified ? [] : (written?.differences ?? []),
    };
  };
  if (first.kind === "full") {
    if (meta.empty) {
      const cleared = Boolean(opts.clearIfEmpty);
      const written = cleared
        ? await target.importStorage({ kind: "full", meta, items: [] })
        : undefined;
      return {
        empty: true,
        cleared,
        tables: 0,
        rows: 0,
        kvEntries: 0,
        chunks: 0,
        alarm: null,
        databaseSize: meta.databaseSize,
        ...checked(written),
      };
    }
    const written = await target.importStorage({
      kind: "full",
      meta,
      items: first.items,
    });
    return {
      empty: false,
      cleared: false,
      tables: meta.tables.length,
      rows: totalRows,
      kvEntries: meta.kvCount,
      chunks: 1,
      alarm: meta.alarm,
      databaseSize: meta.databaseSize,
      ...checked(written),
    };
  }

  // Multi-chunk copy: the source must not change between chunks, or the
  // partial target is wiped and DoCopyConflictError asks the caller to retry.
  // The finished target's fingerprint is checked against the snapshot's like a
  // single-chunk copy's.
  let chunks = 0;
  let written: DoImportCheck | undefined;
  try {
    await target.importStorage({ kind: "begin", meta });
    if (first.items.length > 0) {
      await target.importStorage({ kind: "chunk", items: first.items });
      chunks += 1;
    }
    let cursor: DoExportCursor | null = first.nextCursor;
    while (cursor !== null) {
      const page = await source.exportStorage({
        cursor,
        maxBytes: opts.maxChunkBytes,
      });
      if (page.kind !== "chunk") {
        throw new Error(`unexpected chunk export kind: ${page.kind}`);
      }
      if (page.items.length > 0) {
        await target.importStorage({ kind: "chunk", items: page.items });
        chunks += 1;
      }
      cursor = page.nextCursor;
    }

    const sourceAfter = await source.exportStorage({
      metaOnly: true,
      withFingerprint: true,
    });
    if (
      sourceAfter.kind !== "meta" ||
      !meta.fingerprint ||
      sourceAfter.meta.fingerprint !== meta.fingerprint
    ) {
      throw new DoCopyConflictError(
        "source changed during multi-chunk copy; retry",
      );
    }

    written = await target.importStorage({ kind: "finish", meta });
  } catch (err) {
    // Never leave the target half-imported without indexes, triggers or alarm.
    await target
      .importStorage({ kind: "full", meta: EMPTY_META, items: [] })
      .catch(() => {});
    if (err instanceof DoCopyConflictError) throw err;
    const after = await source
      .exportStorage({ metaOnly: true, withFingerprint: true })
      .catch(() => null);
    if (
      after?.kind === "meta" &&
      meta.fingerprint &&
      after.meta.fingerprint !== meta.fingerprint
    ) {
      throw new DoCopyConflictError(
        "source changed during multi-chunk copy; retry",
      );
    }
    throw err;
  }

  return {
    empty: false,
    cleared: false,
    tables: meta.tables.length,
    rows: totalRows,
    kvEntries: meta.kvCount,
    chunks,
    alarm: meta.alarm,
    databaseSize: meta.databaseSize,
    ...checked(written),
  };
}
