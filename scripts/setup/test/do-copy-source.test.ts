import { describe, expect, it } from "vitest";
import { applyDoCopySource } from "../src/steps/resources.ts";

const BASE = JSON.stringify(
  {
    name: "artifacts",
    durable_objects: {
      bindings: [{ name: "ARTIFACT_RUNTIME", class_name: "ArtifactRuntime" }],
    },
  },
  null,
  2,
);

describe("applyDoCopySource", () => {
  it("leaves config untouched when empty or whitespace", () => {
    expect(applyDoCopySource(BASE, "")).toBe(BASE);
    expect(applyDoCopySource(BASE, "   ")).toBe(BASE);
  });

  it("appends all five script_name DO bindings for a valid peer script", () => {
    const out = JSON.parse(applyDoCopySource(BASE, "open-artifacts"));
    const extras = out.durable_objects.bindings.filter(
      (b: { script_name?: string }) => b.script_name === "open-artifacts",
    );
    expect(extras).toEqual([
      {
        name: "DO_COPY_SOURCE_ARTIFACT_RUNTIME",
        class_name: "ArtifactRuntime",
        script_name: "open-artifacts",
      },
      {
        name: "DO_COPY_SOURCE_USER_PRESENCE",
        class_name: "UserPresence",
        script_name: "open-artifacts",
      },
      {
        name: "DO_COPY_SOURCE_DIRECTORY_SYNC",
        class_name: "DirectorySync",
        script_name: "open-artifacts",
      },
      {
        name: "DO_COPY_SOURCE_BUS_HUB",
        class_name: "BusHub",
        script_name: "open-artifacts",
      },
      {
        name: "DO_COPY_SOURCE_DOC_ROOM",
        class_name: "DocRoom",
        script_name: "open-artifacts",
      },
    ]);
  });

  it("rejects invalid script names and self-binding", () => {
    expect(() => applyDoCopySource(BASE, "Bad_Name")).toThrow(
      /invalid OA_DO_COPY_SOURCE_SCRIPT/,
    );
    expect(() => applyDoCopySource(BASE, "artifacts")).toThrow(
      /must differ from WORKER_NAME/,
    );
  });
});
