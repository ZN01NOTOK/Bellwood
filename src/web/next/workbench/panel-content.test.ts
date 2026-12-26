import { expect, it } from "vitest";
import type { WorkPanelPreview } from "../../file-preview-host.tsx";
import type { Route } from "../../route.ts";
import type { SideChatDraftView } from "../../side-panel.ts";
import { panelContentOf } from "./panel-content.ts";
import type { PanelInput } from "./panel-content.ts";

const preview = { file: { name: "plan.md" } } as unknown as WorkPanelPreview;
const draft: SideChatDraftView = { deviceKey: "", pmId: 4, pmConversationId: 2, returnTarget: { kind: "conversation" } };
const conversation: Route = { view: "conversation", id: 2 };
const everything = { preview, draft, terminal: true, railOpen: true };
const kindOf = (input: PanelInput) => panelContentOf(input)?.kind ?? null;

it("puts what was opened last in front, down to Work", () => {
  expect(kindOf({ ...everything, route: { view: "files", pmId: 4 } })).toBe("reader");
  expect(kindOf({ ...everything, preview: null, route: { view: "files", pmId: 4 } })).toBe("side-chat-draft");
  const rest = { terminal: true, railOpen: true };
  expect(panelContentOf({ ...rest, route: { view: "files", pmId: 4 } })).toEqual({ kind: "files", pmId: 4 });
  expect(panelContentOf({ ...rest, route: { view: "worker", id: 30 } })).toEqual({ kind: "worker", conversationId: 30 });
  expect(panelContentOf({ ...rest, route: { view: "profile", pmId: 4, page: "memory" } })).toEqual({ kind: "profile", pmId: 4, page: "memory" });
  expect(kindOf({ ...rest, route: conversation })).toBe("terminal");
  expect(kindOf({ railOpen: true, route: conversation })).toBe("work");
});

it("opens a page of its own even when Work is closed, and nothing otherwise", () => {
  expect(kindOf({ railOpen: false, route: { view: "worker", id: 30 } })).toBe("worker");
  expect(kindOf({ railOpen: false, route: { view: "profile", pmId: 4 } })).toBe("profile");
  expect(kindOf({ railOpen: false, route: conversation })).toBeNull();
});

it.each<[string, Route | null]>([["Router", { view: "router" }], ["no address", null]])("shows only an opened file on %s", (_, route) => {
  expect(kindOf({ ...everything, route })).toBe("reader");
  expect(kindOf({ ...everything, preview: null, route })).toBeNull();
});
