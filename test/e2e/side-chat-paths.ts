import assert from "node:assert/strict";
import { createMachine } from "xstate";
import { getSimplePaths } from "xstate/graph";

export type Action = "open" | "discard" | "reopen" | "send" | "delete" | "back" | "browse" | "finish";

const draftActions = { send: "chat", delete: "missingDraft" };

// Separate the returned preview and second draft so a simple path can revisit both screens once.
const visit = createMachine({
  types: {} as { events: { type: Action } },
  initial: "preview",
  states: {
    preview: { on: { open: "draft" } },
    draft: { on: { discard: "returned", ...draftActions } },
    returned: { on: { finish: "done", reopen: "secondDraft" } },
    secondDraft: { on: { discard: "restored", ...draftActions } },
    chat: { on: { back: "restored", delete: "missingChat", browse: "done" } },
    missingDraft: { on: { discard: "done" } },
    missingChat: { on: { back: "done" } },
    restored: { on: { finish: "done" } },
    done: { type: "final" },
  },
});

export function fileVisitPaths() {
  const paths = getSimplePaths(visit, { toState: state => state.status === "done", limit: 32 })
    .map(path => path.steps.slice(1).map(step => step.event.type));
  for (const reopened of [false, true]) {
    const label = reopened ? "second draft" : "first draft";
    const visits = paths.filter(path => path.includes("reopen") === reopened);
    for (const back of ["discard", "back"] as const) {
      const returns = visits.filter(path => path.includes("send") === (back === "back"));
      assert.ok(returns.some(path => path.at(-2) === back && path.at(-1) === "finish"),
        `Missing ${back} to preview and directory from ${label}`);
      assert.ok(returns.some(path => path.at(-2) === "delete" && path.at(-1) === back),
        `Missing ${back} after deletion from ${label}`);
    }
    assert.ok(visits.some(path => path.includes("send") && path.at(-1) === "browse"), `Missing Browse after send from ${label}`);
  }
  return paths;
}
