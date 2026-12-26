import { turnEntryOfCommand } from "./router-stream.ts";
import type { RouterCommandRecord } from "../shared/index.ts";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ReferenceOwner } from "./reference-text.ts";
import { OpenReference } from "./use-work-reference.ts";
import { RouterReply } from "./next/chat/router/RouterTurn.tsx";
import { Said } from "./next/chat/messages/Said.tsx";
import { makeMessage } from "./test-utils.ts";
import { settledLength } from "./reply-play/settled.ts";
import { sourceOf } from "./reply-play/source.ts";

afterEach(cleanup);
const project = { deviceId: "00000000-0000-4000-8000-000000000001", pmId: 1, pmCreatedAt: 1, projectId: 5 };
const other = { ...project, deviceId: "00000000-0000-4000-8000-000000000002" };
const owner = { selfId: project.deviceId, project };

it("activates only versioned agent Markdown and keeps existing links and code intact", () => {
  const open = vi.fn();
  const text = "Pay [[Worker #19 Review]]。\n\n- [[G12]]\n\n> [[G2]]\n\n| Jobs |\n| --- |\n| [[G1]] |\n\n`[[G3]]` [[[G4]]](https://example.org) [[[G5]]](/tmp/a)\n\n```\n[[G6]]\n```";
  const show = (referenceVersion?: number) => <OpenReference value={open}><ReferenceOwner value={owner}>
    <Said message={makeMessage({ id: 8, text, meta: { referenceVersion } })} />
  </ReferenceOwner></OpenReference>;
  const view = render(show());
  expect(screen.queryByRole("button", { name: "Worker #19 Review" })).toBeNull();
  view.rerender(show(1));
  expect(view.container.querySelectorAll("button.t-link")).toHaveLength(4);
  expect(open).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Worker #19 Review" }));
  expect(open).toHaveBeenCalledWith({ kind: "worker", id: 19, source: { ...project, device: "" } });
  expect(screen.getByRole("link").getAttribute("href")).toBe("https://example.org");
  expect(screen.getByRole("link").textContent).toBe("[[G4]]");
});

it.each([
  ["", "，www."],
  ["www.，", ""],
  ["www.，\\[[G12]] [[G&#49;2]] &amp; 🦉 ", "，[[G&#49;2]]"],
  ["[[G&#49;2]]，", " \\[[G12]]，www."],
  ["[see www.example.org \\[[G12]] ", " [[G&#49;2]]"],
  ["> Intro\n> &#x1F989; ", "，www."],
  ["www.，&#91;&#91;G12]] ", " [[G&#49;2]]，www."],
])("keeps the literal project marker and its source range between %j and %j", (before, after) => {
  const marker = "[[G12]]";
  const text = before + marker + after + "\n\n[site](https://example.org) www.example.org，完";
  const { container } = render(<OpenReference value={vi.fn()}><ReferenceOwner value={owner}>
    <Said message={makeMessage({ id: 8, text, meta: { referenceVersion: 1 } })} />
  </ReferenceOwner></OpenReference>);
  const button = screen.getByRole("button", { name: "G12" });
  expect(container.querySelectorAll("button.t-link")).toHaveLength(1);
  expect(sourceOf(button, 0)).toEqual({ start: before.length, end: before.length + marker.length });
  expect(screen.getByRole("link", { name: "site" })).toHaveAttribute("href", "https://example.org");
  expect(screen.getAllByRole("link", { name: "www.example.org" }).at(-1)).toHaveAttribute("href", "http://www.example.org");
});

it("changes Router attribution with the saved answer even for identical visible labels", () => {
  const open = vi.fn();
  const show = (source: typeof project) => <OpenReference value={open}><ReferenceOwner value={owner}>
    <RouterReply playKey="command" context={{ referenceVersion: 1, referenceSources: { P1: source } }} text="[[P1/G12]] [[G2]] [[P3/G1]]" />
  </ReferenceOwner></OpenReference>;
  const view = render(show(project));
  fireEvent.click(screen.getByRole("button", { name: "G12" }));
  view.rerender(show(other));
  fireEvent.click(screen.getByRole("button", { name: "G12" }));
  expect(open.mock.calls.map(([target]) => target.source.device)).toEqual(["", other.deviceId]);
  expect(view.container.textContent).toContain("G12 [[G2]] [[P3/G1]]");
});

it("holds both brackets through every prefix of a streamed reference", () => {
  const text = "[[Worker #19 Review]]";
  for (let i = 1; i < text.length; i++) expect(settledLength(text.slice(0, i))).toBe(0);
  expect(settledLength(text + " ")).toBe(text.length + 1);
});

it("keeps escapes, entities, untrusted senders, absent versions and missing owners inert in identical text", () => {
  const open = vi.fn();
  const text = "\\[\\[G12\\]\\] &#91;&#91;G12&#93;&#93; [[G&#49;2]] [[G12]]";
  const show = (sender: "user" | "pm" | "agent", referenceVersion?: number, missing = false) => (
    <OpenReference value={open}><ReferenceOwner value={owner}>
      <Said message={makeMessage({ id: 8, text, sender, meta: { referenceVersion } })} referenceSource={missing ? null : project} />
    </ReferenceOwner></OpenReference>
  );
  const view = render(show("agent", 1));
  expect(view.container.querySelectorAll(".t-link")).toHaveLength(1);
  expect(view.container.textContent).toContain("[[G12]] [[G12]] [[G12]] G12");
  for (const row of [show("pm", 1), show("user", 1), show("agent"), show("agent", 1, true)]) {
    view.rerender(row);
    expect(view.container.querySelectorAll(".t-link")).toHaveLength(0);
  }
});

it("keeps the receipt identity for a forward and never substitutes local for a missing or symbolic device", () => {
  const destination = (deviceId: string) => {
    const command: RouterCommandRecord = {
      id: 1, clientId: "test", vendor: "claude", inputText: "Check", model: null, effort: null, status: "dispatched",
      createdAt: 100, updatedAt: 100, durationMs: 0, plan: null, error: null,
      dispatched: [{ ...project, deviceId, ok: true, conversationId: 4, messageId: 6, op: "pm.forward" }],
    };
    return turnEntryOfCommand(command, project.deviceId, true).destinations[0]!;
  };
  expect(destination(project.deviceId)).toMatchObject({ deviceKey: "", pmCreatedAt: 1, projectId: 5, pmId: 1, conversationId: 4 });
  expect(destination(other.deviceId)).toMatchObject({ deviceKey: other.deviceId, pmCreatedAt: 1 });
  expect(destination("self").pmCreatedAt).toBeUndefined();
  expect(destination("").pmCreatedAt).toBeUndefined();
});

it("keeps source boundaries around a Router reference between two pictures", () => {
  const first = "![A](https://example.org/a.png)";
  const last = "![B](https://example.org/b.png)";
  const marker = "[[P1/G12]]";
  const before = first + " &amp; \\" + marker + " ";
  const text = before + marker + " next " + last;
  const { container } = render(<OpenReference value={vi.fn()}><ReferenceOwner value={owner}>
    <RouterReply playKey="command" context={{ referenceVersion: 1, referenceSources: { P1: project } }} text={text} />
  </ReferenceOwner></OpenReference>);
  const end = before.length + marker.length;
  expect(screen.getByRole("button", { name: "G12" })).toHaveAttribute("data-source", `${before.length}:${end}`);
  expect(sourceOf(screen.getByText("G12").firstChild!, 0)).toEqual({ start: before.length, end });
  expect(screen.getByText("next")).toHaveAttribute("data-source", `${end}:${text.length - last.length}`);
  expect([...container.querySelectorAll("[data-source-image]")].map(node => node.getAttribute("data-source")))
    .toEqual([`0:${first.length}`, `${text.length - last.length}:${text.length}`]);
});
