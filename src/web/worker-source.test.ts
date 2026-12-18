import { describe, expect, it } from "vitest";
import { liveWorkerSource, type WorkerSource } from "./worker-source.ts";

const files = { view: "files", pmId: 2 } as const;
const source: WorkerSource = { device: "local", id: 50, entryId: 2, back: files };

describe("liveWorkerSource", () => {
  it("holds only for the Worker route it was recorded for, on the same device", () => {
    expect(liveWorkerSource(source, { view: "worker", id: 50 }, "local")).toBe(source);
    expect(liveWorkerSource(source, { view: "worker", id: 50 }, "dev_other")).toBeNull();
    expect(liveWorkerSource(source, { view: "worker", id: 51 }, "local")).toBeNull();
    expect(liveWorkerSource(source, files, "local")).toBeNull();
    expect(liveWorkerSource(source, { view: "router" }, "local")).toBeNull();
    expect(liveWorkerSource(source, null, "local")).toBeNull();
    expect(liveWorkerSource(null, { view: "worker", id: 50 }, "local")).toBeNull();
  });
});
