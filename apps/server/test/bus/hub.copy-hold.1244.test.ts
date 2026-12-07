// #1244: the cut's hold. From closeSocketsForCopy until resumeAfterCopy the hub
// arms no alarm and its alarm writes nothing, so its state reads the same from
// its export to the cut's check; the import carries the hold to the target.
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { BusHub, COPY_HOLD_KEY, COPY_HOLD_MS } from "../../src/bus/hub.js";
import { hubOf } from "./helpers.js";

const HOUR = 3_600_000;
const inHub = async <R>(fn: (i: BusHub, s: DurableObjectState) => R) =>
  runInDurableObject(await hubOf(), fn);

afterEach(async () => {
  await inHub(async (i, s) => {
    BusHub.setTestClock(i, null);
    await i.resumeAfterCopy();
    await s.storage.deleteAlarm();
    s.storage.sql.exec("delete from receipts");
  });
});

/** Two final, notified receipts `age` ms old at `now`: the older one is past retention when age is. */
const insertReceipts = (s: DurableObjectState, at: number) => {
  for (const [id, t] of [
    ["old", at],
    ["new", at + 1],
  ] as const) {
    s.storage.sql.exec(
      `insert into receipts (id, org_id, namespace, to_agent, to_name, from_agent, from_name, state, size, created_at, expires_at, acked_at, notified_at, final_at)
       values (?, 'o', 'n', 'a', 'a', 'b', 'b', 'acked', 1, ?, ?, ?, ?, ?)`,
      id,
      t,
      t + HOUR,
      t,
      t,
      t,
    );
  }
};

const receiptIds = () =>
  inHub((_, s) =>
    s.storage.sql
      .exec<{ id: string }>("select id from receipts order by rowid")
      .toArray()
      .map((r) => r.id),
  );

describe("BusHub copy hold (#1244)", () => {
  it("closeSocketsForCopy keeps the alarm in the hold and sets the hold's deadline as the alarm", async () => {
    const now = Date.now() + 1000 * HOUR;
    const at = now + 10 * HOUR;
    await inHub(async (i, s) => {
      BusHub.setTestClock(i, now);
      await s.storage.setAlarm(at);
    });
    await inHub((i) => i.closeSocketsForCopy());
    const [alarm, hold] = await inHub(async (_, s) => [
      await s.storage.getAlarm(),
      await s.storage.get(COPY_HOLD_KEY),
    ]);
    expect(hold).toEqual({ alarm: at, until: now + COPY_HOLD_MS });
    expect(alarm).toBe(now + COPY_HOLD_MS);
  });

  it("an alarm that runs before the deadline writes nothing and keeps the deadline as the alarm", async () => {
    const now = Date.now() + 1000 * HOUR;
    await inHub((i, s) => {
      BusHub.setTestClock(i, now);
      insertReceipts(s, now - 48 * HOUR);
    });
    await inHub((i) => i.closeSocketsForCopy());
    // An alarm set behind the hold's back, as a late event would.
    await runDurableObjectAlarm(await hubOf());
    expect(await receiptIds()).toEqual(["old", "new"]);
    expect(await inHub((_, s) => s.storage.getAlarm())).toBe(
      now + COPY_HOLD_MS,
    );
    expect(await inHub((_, s) => s.storage.get(COPY_HOLD_KEY))).toBeDefined();
  });

  it("the alarm at the deadline ends the hold on its own, with no resumeAfterCopy", async () => {
    const now = Date.now() + 1000 * HOUR;
    await inHub((i, s) => {
      BusHub.setTestClock(i, now);
      insertReceipts(s, now - 48 * HOUR);
    });
    await inHub((i) => i.closeSocketsForCopy());
    await inHub((i) => BusHub.setTestClock(i, now + COPY_HOLD_MS));
    await runDurableObjectAlarm(await hubOf());
    expect(await inHub((_, s) => s.storage.get(COPY_HOLD_KEY))).toBeUndefined();
    // Resumed: the next alarm does the housekeeping the hold held back.
    await inHub((_, s) => s.storage.setAlarm(Date.now()));
    await runDurableObjectAlarm(await hubOf());
    expect(await receiptIds()).toEqual(["new"]);
  });

  it("the same alarm purges the receipt past retention once the hold ends", async () => {
    const now = Date.now() + 1000 * HOUR;
    await inHub((i, s) => {
      BusHub.setTestClock(i, now);
      insertReceipts(s, now - 48 * HOUR);
    });
    await inHub((i) => i.closeSocketsForCopy());
    expect(await inHub((i) => i.resumeAfterCopy())).toBe(true);
    await inHub((_, s) => s.storage.setAlarm(Date.now()));
    await runDurableObjectAlarm(await hubOf());
    expect(await receiptIds()).toEqual(["new"]);
  });

  it("resumeAfterCopy clears the hold and re-arms the kept alarm, at the latest now", async () => {
    const now = Date.now() + 1000 * HOUR;
    const kept = now + 5 * HOUR;
    await inHub(async (i, s) => {
      BusHub.setTestClock(i, now);
      await s.storage.setAlarm(kept);
    });
    await inHub((i) => i.closeSocketsForCopy());
    expect(await inHub((i) => i.resumeAfterCopy())).toBe(true);
    const [alarm, hold] = await inHub(async (_, s) => [
      await s.storage.getAlarm(),
      await s.storage.get(COPY_HOLD_KEY),
    ]);
    expect(hold).toBeUndefined();
    expect(alarm).not.toBeNull();
    expect(alarm as number).toBeLessThanOrEqual(kept);
    expect(await inHub((i) => i.resumeAfterCopy())).toBe(false);
  });

  it("an import carries the hold and its deadline alarm to the target", async () => {
    const now = Date.now() + 1000 * HOUR;
    await inHub(async (i, s) => {
      BusHub.setTestClock(i, now);
      insertReceipts(s, now - 48 * HOUR);
      await s.storage.setAlarm(now + HOUR);
    });
    await inHub((i) => i.closeSocketsForCopy());
    const snapshot = await inHub((i) => i.exportStorage());
    if (snapshot.kind !== "full") throw new Error(`kind ${snapshot.kind}`);
    const target = await hubOf(`copy-hold-${crypto.randomUUID()}`);
    await runInDurableObject(target, async (i: BusHub) => {
      await i.importStorage({
        kind: "full",
        meta: snapshot.meta,
        items: snapshot.items,
      });
    });
    const [alarm, hold] = await runInDurableObject(
      target,
      async (_: BusHub, s: DurableObjectState) => [
        await s.storage.getAlarm(),
        await s.storage.get(COPY_HOLD_KEY),
      ],
    );
    expect(hold).toEqual({ alarm: now + HOUR, until: now + COPY_HOLD_MS });
    expect(alarm).toBe(now + COPY_HOLD_MS);
    expect(
      await runInDurableObject(target, (i: BusHub) => i.resumeAfterCopy()),
    ).toBe(true);
  });
});
