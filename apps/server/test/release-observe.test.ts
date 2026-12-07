import { describe, expect, it } from "vitest";
import { RELEASE_LAG_HUB } from "../src/bus/updates.js";
import type { Env } from "../src/env.js";
import { observeRunningRelease } from "../src/index.js";
import { DO_COPY_PATH } from "../src/runtime/do-copy.js";

/** A BUS_HUB stand-in that records each hub name reached and each observeRelease call. */
function recordingHub() {
  const reached: string[] = [];
  const observed: Array<[string, string]> = [];
  const ns = {
    idFromName: (name: string) => name,
    get: (id: string) => {
      reached.push(id);
      return {
        observeRelease: (running: string, previous: string) => {
          observed.push([running, previous]);
          return Promise.resolve();
        },
      };
    },
  } as unknown as NonNullable<Env["BUS_HUB"]>;
  const waited: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => waited.push(p) };
  return { env: { BUS_HUB: ns }, ctx, reached, observed, waited };
}

const RUNNING = "0.339.0";
const PREVIOUS = "0.338.0";

describe("release observation on the app host (#1244)", () => {
  it("observes nothing on a do-copy request, so a copy into the release-lag hub is checked as written", async () => {
    const h = recordingHub();
    observeRunningRelease(h.env, h.ctx, DO_COPY_PATH, RUNNING, PREVIOUS);
    await Promise.all(h.waited);
    expect(h.reached).toEqual([]);
    expect(h.observed).toEqual([]);
  });

  it("observes the running release on the first other request, also after do-copy requests", async () => {
    const h = recordingHub();
    observeRunningRelease(h.env, h.ctx, DO_COPY_PATH, RUNNING, PREVIOUS);
    observeRunningRelease(h.env, h.ctx, DO_COPY_PATH, RUNNING, PREVIOUS);
    observeRunningRelease(h.env, h.ctx, "/healthz", RUNNING, PREVIOUS);
    observeRunningRelease(h.env, h.ctx, "/", RUNNING, PREVIOUS);
    await Promise.all(h.waited);
    expect(h.reached).toEqual([RELEASE_LAG_HUB]);
    expect(h.observed).toEqual([[RUNNING, PREVIOUS]]);
  });
});
