import { describe, expect, it } from "vitest";
import {
  type DoStorageMeta,
  type DoTableSchema,
  metaDifferences,
} from "../src/runtime/do-snapshot.js";

// #1244: a copy whose check fails names each part of the snapshot's meta that
// the copy as written holds otherwise.

function table(name: string, rowCount: number): DoTableSchema {
  return {
    name,
    sql: `CREATE TABLE ${name} (k TEXT PRIMARY KEY, v TEXT)`,
    columns: ["k", "v"],
    pkColumns: ["k"],
    includeHiddenRowid: true,
    rowidCol: "_rowid_",
    rowCount,
  };
}

function meta(over: Partial<DoStorageMeta> = {}): DoStorageMeta {
  return {
    version: 1,
    empty: false,
    databaseSize: 4096,
    tables: [table("mail", 2), table("agents", 1)],
    indexes: ["CREATE INDEX mail_to ON mail (v)"],
    triggers: [],
    sequences: [{ name: "mail", seq: 2 }],
    kvCount: 3,
    alarm: 1795000000000,
    ...over,
  } as DoStorageMeta;
}

describe("metaDifferences (#1244)", () => {
  it("names nothing but equal structure when snapshot and copy agree", () => {
    expect(metaDifferences(meta(), meta())).toEqual([
      "structure and counts equal",
    ]);
  });

  it("names the alarm, the KV count and each table that differs", () => {
    const written = meta({
      alarm: null,
      kvCount: 2,
      tables: [table("mail", 1), table("receipts", 0)],
    });
    expect(metaDifferences(meta(), written)).toEqual([
      "alarm 1795000000000 != null",
      "kvCount 3 != 2",
      "table mail rows 2 != 1",
      "table agents missing",
      "table receipts extra",
    ]);
  });

  it("names a table whose DDL, columns or hidden rowid differ", () => {
    const changed: DoTableSchema = {
      ...table("mail", 2),
      sql: "CREATE TABLE mail (k TEXT PRIMARY KEY, v TEXT, w INTEGER)",
      columns: ["k", "v", "w"],
      includeHiddenRowid: false,
    };
    expect(
      metaDifferences(meta(), meta({ tables: [changed, table("agents", 1)] })),
    ).toEqual([
      "table mail DDL differs",
      "table mail columns differ",
      "table mail hidden rowid differs",
    ]);
  });

  it("names the indexes, triggers and sequences that differ", () => {
    const written = meta({
      indexes: [],
      triggers: ["CREATE TRIGGER t AFTER INSERT ON mail BEGIN SELECT 1; END"],
      sequences: [{ name: "mail", seq: 3 }],
    });
    expect(metaDifferences(meta(), written)).toEqual([
      "indexes 1 != 0",
      "triggers 0 != 1",
      "sequences 1 != 1 (text differs)",
    ]);
  });
});
