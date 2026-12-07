import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  alarmAsCopied,
  type DoExportResult,
  exportStoragePage,
  importStorageOp,
} from "../src/runtime/do-snapshot.js";

// #1244 fix 5: the runtime reads back an alarm set at a time already past as
// the moment it was set. A copy whose snapshot's alarm came due before the
// target set it verifies; any other alarm must read back as the snapshot's.

describe("alarmAsCopied", () => {
  const due = 1_000;
  const setAt = 1_500;
  const readAt = 1_520;

  it("takes a due snapshot alarm that read back inside the set window as the snapshot's", () => {
    expect(alarmAsCopied(due, setAt, setAt, readAt)).toBe(due);
    expect(alarmAsCopied(due, readAt, setAt, readAt)).toBe(due);
    expect(alarmAsCopied(setAt, setAt + 10, setAt, readAt)).toBe(setAt);
  });

  it("keeps a future alarm as read, so 1 ms off fails the check", () => {
    const future = readAt + 60_000;
    expect(alarmAsCopied(future, future + 1, setAt, readAt)).toBe(future + 1);
    expect(alarmAsCopied(future, future, setAt, readAt)).toBe(future);
    // A future snapshot alarm that read back inside the window is no clamp.
    expect(alarmAsCopied(setAt + 1, setAt + 5, setAt, readAt)).toBe(setAt + 5);
  });

  it("keeps a due alarm that read back outside the set window as read", () => {
    expect(alarmAsCopied(due, setAt - 1, setAt, readAt)).toBe(setAt - 1);
    expect(alarmAsCopied(due, readAt + 1, setAt, readAt)).toBe(readAt + 1);
    expect(alarmAsCopied(due, due + 1, setAt, readAt)).toBe(due + 1);
  });

  it("keeps an absent alarm on either side, and one set without a window", () => {
    expect(alarmAsCopied(null, setAt, setAt, readAt)).toBe(setAt);
    expect(alarmAsCopied(due, null, setAt, readAt)).toBeNull();
    expect(alarmAsCopied(due, setAt, null, readAt)).toBe(setAt);
  });
});

describe("a copy whose alarm comes due during the copy", () => {
  it("verifies on the target although the runtime reads the alarm back as the moment it was set", async () => {
    const ns = env.USER_PRESENCE;
    if (!ns) throw new Error("missing test DO binding USER_PRESENCE");
    const name = `alarm-due:${crypto.randomUUID()}`;
    const src = ns.get(ns.idFromName(`${name}:src`));
    const dst = ns.get(ns.idFromName(`${name}:dst`));

    const snap = await runInDurableObject(src, async (_i, state) => {
      await state.storage.put("k", "v");
      await state.storage.setAlarm(Date.now() + 20);
      const out: DoExportResult = await exportStoragePage(state.storage, {
        withFingerprint: true,
      });
      await state.storage.deleteAlarm();
      return out;
    });
    if (snap.kind !== "full") throw new Error(`export was ${snap.kind}`);
    const dueAt = snap.meta.alarm;
    expect(dueAt).not.toBeNull();

    // The snapshot's alarm comes due before the target sets it.
    await new Promise((resolve) => setTimeout(resolve, 60));

    const out = await runInDurableObject(dst, async (_i, state) => {
      const check = await importStorageOp(state.storage, {
        kind: "full",
        meta: snap.meta,
        items: snap.items,
      });
      const readBack = await state.storage.getAlarm();
      await state.storage.deleteAlarm();
      return { check, readBack };
    });
    // The runtime moved the alarm to the moment it was set ...
    expect(out.readBack).not.toBe(dueAt);
    expect(out.readBack).toBeGreaterThan(dueAt as number);
    // ... and the copy still verifies against the snapshot.
    expect(out.check?.fingerprint).toBe(snap.meta.fingerprint);
    expect(out.check?.differences).toEqual([]);
  });
});
