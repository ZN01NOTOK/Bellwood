import { describe, expect, it } from "vitest";
import { INFO_PAGES, infoPageTitle, infoRowsOf, type InfoRowsInput } from "./info-rows.ts";
import { parseRoute, routeHash } from "./route.ts";
import { makePersonaChange } from "./test-utils.ts";

function baseInput(overrides: Partial<InfoRowsInput> = {}): InfoRowsInput {
  return {
    pm: { archivedAt: null },
    persona: {
      text: "Keep changes small.",
      changes: [makePersonaChange({ id: 1 }), makePersonaChange({ id: 2 })],
      workerRoleCount: 2,
      envKeyCount: 1,
    },
    modelText: "Opus 5.5 Max",
    folders: [{ path: "/Users/me/code/payments-api", isMain: true }],
    triggers: [{ status: "active" }, { status: "active" }, { status: "completed" }],
    capabilities: { enabled: 12, total: 14 },
    memoryFiles: 3,
    hasProject: true,
    setupCommand: "pnpm install",
    ...overrides,
  };
}

describe("infoRowsOf", () => {
  it("returns Model and Folders in the first group", () => {
    const [first] = infoRowsOf(baseInput());
    expect(first).toEqual([
      { page: "model", label: "Model", value: "Opus 5.5 Max" },
      { page: "folders", label: "Folders", value: "payments-api" },
    ]);
  });

  it("returns Triggers, Capabilities, Memory, Worker roles, Environment, Worktree setup, and History in the second group", () => {
    const [, second] = infoRowsOf(baseInput());
    expect(second).toEqual([
      { page: "triggers", label: "Triggers", value: "2" },
      { page: "capabilities", label: "Capabilities", value: "12/14" },
      { page: "memory", label: "Memory", value: "19 B, 3 files" },
      { page: "roles", label: "Worker roles", value: "2" },
      { page: "environment", label: "Environment", value: "1 var" },
      { page: "worktree", label: "Worktree setup", value: "Configured" },
      { page: "history", label: "History", value: "2" },
    ]);
  });

  it("omits Worker roles and Worktree setup when the PM has no project", () => {
    const [, second] = infoRowsOf(baseInput({ hasProject: false, setupCommand: null }));
    expect(second!.map((r) => r.page)).toEqual(["triggers", "capabilities", "memory", "environment", "history"]);
    const [, withNone] = infoRowsOf(
      baseInput({
        hasProject: true,
        setupCommand: null,
        persona: { text: "Keep changes small.", changes: [], workerRoleCount: 0, envKeyCount: 0 },
      }),
    );
    expect(withNone!.find((r) => r.page === "roles")?.value).toBe("None");
    expect(withNone!.find((r) => r.page === "environment")?.value).toBe("None");
    expect(withNone!.find((r) => r.page === "worktree")?.value).toBe("None");
  });

  it("shows the main folder's name for one folder and the count for several", () => {
    const [one] = infoRowsOf(baseInput({ folders: [{ path: "C:\\work\\bellwood\\", isMain: true }] }));
    expect(one!.find((r) => r.page === "folders")?.value).toBe("bellwood");

    const [many] = infoRowsOf(
      baseInput({
        folders: [
          { path: "/Users/me/code/bellwood", isMain: true },
          { path: "/Users/me/code/docs", isMain: false },
          { path: "/Users/me/code/scripts", isMain: false },
        ],
      }),
    );
    expect(many!.find((r) => r.page === "folders")?.value).toBe("3");

    const [none] = infoRowsOf(baseInput({ folders: [] }));
    expect(none!.find((r) => r.page === "folders")?.value).toBe("None");
  });

  it("omits Capabilities for an archived PM", () => {
    const [, second] = infoRowsOf(baseInput({ pm: { archivedAt: 1_700_000_000_000 } }));
    expect(second!.map((r) => r.page)).toEqual(["triggers", "memory", "roles", "environment", "worktree", "history"]);
  });

  it("summarizes memory bytes, files, issues, or Empty", () => {
    const [, bytesOnly] = infoRowsOf(baseInput({ persona: { text: "Rule 1", changes: [] }, memoryFiles: 0 }));
    expect(bytesOnly!.find((r) => r.page === "memory")?.value).toBe("6 B");

    const [, withIssues] = infoRowsOf(
      baseInput({
        persona: {
          text: "Rule 1",
          changes: [],
          findings: [
            { kind: "file_not_indexed", path: "notes.md" },
            { kind: "constructor" },
            { kind: "loose_text", line: 1, bytes: 6 },
          ] as NonNullable<InfoRowsInput["persona"]["findings"]>,
        },
        memoryFiles: 2,
      }),
    );
    expect(withIssues!.find((r) => r.page === "memory")?.value).toBe("6 B, 1 issue");

    const [, emptyRows] = infoRowsOf(baseInput({ persona: { text: "   \n ", changes: [] }, memoryFiles: 0 }));
    expect(emptyRows!.find((r) => r.page === "memory")?.value).toBe("Empty");
  });

  it("leaves capabilities null while loading and omits unknown file count from Memory", () => {
    const [, second] = infoRowsOf(baseInput({ capabilities: null, memoryFiles: null }));
    expect(second!.find((r) => r.page === "capabilities")?.value).toBeNull();
    expect(second!.find((r) => r.page === "memory")?.value).toBe("19 B");
  });
});

describe("INFO_PAGES", () => {
  it("parses every Info page from #/pm/<id>/<page> and rejects unknown pages", () => {
    for (const page of INFO_PAGES) {
      expect(infoPageTitle(page).length).toBeGreaterThan(0);
      const route = { view: "profile" as const, pmId: 4, page };
      expect(routeHash(route)).toBe(`#/pm/4/${page}`);
      expect(parseRoute(`#/pm/4/${page}`)).toEqual(route);
    }
    for (const bad of ["#/pm/4/unknown", "#/pm/4/model/extra", "#/pm/4/__proto__", "#/c/4/model", "#/w/4/triggers"]) {
      expect(parseRoute(bad)).toBeNull();
    }
  });
});
