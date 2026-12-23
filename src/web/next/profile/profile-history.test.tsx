import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentVendor, PersonaChange, PersonaView } from "../../../shared/index.ts";
import type { InfoPage } from "../../info-rows.ts";
import { SETTLE_MS } from "../../limits.ts";
import { pointerClick } from "../../test-pointer.ts";
import { FakeApi, makePersonaChange, makePersonaView, makePm, makeProject, makeSnapshot } from "../../test-utils.ts";
import { ProfilePane } from "./index.tsx";

const FAILED = { status: 500, body: { code: "busy", error: "busy" } };
const today = new Date();
const at = (daysAgo: number, hour: number) => new Date(today.getFullYear(), today.getMonth(), today.getDate() - daysAgo, hour, 5).getTime();
const same = { textBefore: "Rules", textAfter: "Rules" };
const EDIT = makePersonaChange({ id: 5, textBefore: "Be short.", textAfter: "Be short.\n\n- [rule] Ask **first**", createdAt: at(0, 0) });
const MODEL = makePersonaChange({ id: 4, actor: "pm", ...same, modelBefore: null, modelAfter: "opus", reason: "It is better at long work", createdAt: at(1, 9) });
const viewOf = (...changes: PersonaChange[]): PersonaView => makePersonaView({ changes, revertableChangeId: changes[0]?.id ?? null });
/** What the server answers: the same list with one more change on top. */
const undone = (view: PersonaView, id = view.changes[0]!.id + 1): PersonaView => {
  const last = view.changes[0]!;
  return viewOf(makePersonaChange({ id, textBefore: last.textAfter, textAfter: last.textBefore, revertOf: last.id, createdAt: at(0, 0) }), ...view.changes);
};

let api: FakeApi;
let view: PersonaView;
beforeEach(() => {
  view = viewOf(EDIT, MODEL);
  api = new FakeApi(makeSnapshot({}));
  api.getPersona = () => ({ status: 200, body: view });
  api.revertPersona = () => {
    view = undone(view);
    return { status: 200, body: { changed: true, persona: view } };
  };
  api.install();
});
afterEach(() => {
  vi.restoreAllMocks();
});

const noop = () => {};
function Column({ start = "history", id = 1, rev = 0, readOnly = false, archived = false }: { start?: InfoPage | null; id?: number; rev?: number; readOnly?: boolean; archived?: boolean }) {
  const [page, setPage] = useState<InfoPage | null>(start);
  return (
    <ProfilePane
      key={id} pm={makePm({ id, name: `Project ${id}`, archivedAt: archived ? 1_000 : null })} project={makeProject({ pmId: id })} folders={[]} triggers={[]}
      rev={rev} renewing={false} page={page} readOnly={readOnly} pinned={false} pinDisabled={false} defaultFallback="off"
      onNavigate={setPage} onClose={noop} onTogglePin={noop} onArchived={noop} onBrowseFolder={noop} onOpenCapabilities={noop} onManageProviders={noop}
    />
  );
}

const undo = () => screen.getByRole("button", { name: "Undo" });
const rows = () => screen.getAllByRole("group").filter((group) => group.className === "t-set-row").map((group) => group.textContent);
const reverts = () => api.callsTo("POST", /^\/api\/persona-changes\/\d+\/revert$/).map(({ path }) => Number(path.split("/")[3]));
/** The controls take no press that began in their first half second. */
const settled = () => act(() => new Promise((resolve) => setTimeout(resolve, SETTLE_MS)));
const open = async (props: Parameters<typeof Column>[0] = {}) => {
  const shown = render(<Column {...props} />);
  await screen.findByRole("button", { name: "Undo" });
  await settled();
  return shown;
};

describe("Profile history", () => {
  it("lists who changed what by day, with Undo on the latest change only", async () => {
    await open();
    expect(within(screen.getByRole("group", { name: "Today" })).getAllByRole("group")).toHaveLength(1);
    expect(screen.getByRole("group", { name: "Yesterday" })).toBeInTheDocument();
    expect(rows()).toEqual(["You edited the memory00:05Undo", "Project manager set model to Opus: It is better at long work09:05"]);
    expect(screen.getByTitle("Project manager set model to Opus: It is better at long work")).toBeInTheDocument();
    expect(screen.getAllByRole("button").map((item) => item.getAttribute("aria-label") ?? item.textContent)).toEqual(["Back", "Close", "You edited the memory00:05", "Undo"]);
  });

  it("opens a change of the memory on the text as it was written, and keeps it open when another change arrives", async () => {
    const { rerender } = await open();
    const name = screen.getByRole("button", { name: /^You edited the memory/ });
    expect(name).toHaveAttribute("aria-expanded", "false");
    await userEvent.click(name);
    expect(screen.getByRole("group", { name: "Before" })).toHaveTextContent("BeforeBe short.");
    const after = screen.getByRole("group", { name: "After" });
    expect([...after.querySelectorAll("p")].map((line) => line.textContent)).toEqual(["Be short.", "- [rule] Ask **first**"]);
    view = viewOf(makePersonaChange({ id: 6, actor: "pm", textBefore: "", textAfter: "New", createdAt: at(0, 0) }), ...view.changes);
    rerender(<Column rev={1} />);
    await screen.findByRole("button", { name: /^Project manager edited the memory/ });
    expect(screen.getByRole("button", { name: /^You edited the memory/ })).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("group", { name: "After" })).toHaveTextContent("Ask");
    await userEvent.click(screen.getByRole("button", { name: /^Project manager edited the memory/ }));
    expect(screen.getByRole("group", { name: /^Before ?Empty$/ })).toBeInTheDocument();
  });

  it("names a provider that this version does not know", async () => {
    view = viewOf(makePersonaChange({ id: 5, ...same, vendorAfter: "future-vendor" as AgentVendor, createdAt: at(0, 0) }));
    await open();
    expect(rows()[0]).toMatch(/^You set provider to future-vendor/i);
  });

  it("says that there are no changes yet", async () => {
    view = viewOf();
    render(<Column />);
    expect(await screen.findByText("No changes yet")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
  });

  it("opens from its row, and Back returns the focus", async () => {
    render(<Column start={null} />);
    const row = () => within(screen.getByRole("group", { name: "History" })).getByRole("button");
    await screen.findByRole("group", { name: "History" });
    row().focus();
    await userEvent.keyboard("{Enter}");
    expect(screen.getByRole("button", { name: "Back" })).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    expect(row()).toHaveFocus();
  });

  it("can go back while it could not load, and tries again", async () => {
    api.getPersona = () => FAILED;
    render(<Column />);
    const again = await screen.findByRole("button", { name: "Try again" });
    expect(screen.getByRole("region", { name: "History" })).toContainElement(screen.getByRole("button", { name: "Back" }));
    api.getPersona = () => ({ status: 200, body: view });
    await userEvent.click(again);
    expect(await screen.findByRole("button", { name: "Undo" })).toBeInTheDocument();
  });
});

describe("Undo", () => {
  it("undoes the latest change, moves the focus to the next Undo, and a double click undoes once", async () => {
    await open();
    const first = undo();
    await pointerClick(first);
    await waitFor(() => expect(rows()[0]).toMatch(/^You undid a change/));
    expect(undo()).not.toBe(first);
    expect(undo()).toHaveFocus();
    await pointerClick(undo());
    expect(reverts()).toEqual([5]);
    await settled();
    await pointerClick(undo());
    await waitFor(() => expect(reverts()).toEqual([5, 6]));
  });

  it("does not take a held Enter for a second press", async () => {
    await open();
    undo().focus();
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(rows()).toHaveLength(3));
    await settled();
    expect(fireEvent.keyDown(undo(), { key: "Enter", repeat: true })).toBe(false);
    expect(reverts()).toEqual([5]);
  });

  it("says why it failed, keeps the strip while it tries again, and leaves the focus on Undo", async () => {
    api.revertPersona = () => FAILED;
    await open();
    await pointerClick(undo());
    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn’t undo: Too busy right now. Try again shortly");
    expect(rows()).toHaveLength(2);
    await settled();
    let answer!: () => void;
    api.revertPersona = () => new Promise((resolve) => {
      answer = () => {
        view = undone(view);
        resolve({ status: 200, body: { changed: true, persona: view } });
      };
    });
    await pointerClick(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Try again" })).toHaveAttribute("aria-busy", "true"));
    expect(undo()).toHaveAttribute("aria-disabled", "true");
    await waitFor(() => expect(reverts()).toEqual([5, 5]));
    await act(async () => answer());
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(rows()[0]).toMatch(/^You undid a change/);
    expect(undo()).toHaveFocus();
  });

  it("closes the failure and returns to Undo", async () => {
    api.revertPersona = () => FAILED;
    await open();
    await pointerClick(undo());
    await screen.findByRole("alert");
    await settled();
    await pointerClick(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(undo()).toHaveFocus();
  });

  it("shows the newer change and offers no second try when someone else was first", async () => {
    await open();
    api.revertPersona = () => {
      view = viewOf(makePersonaChange({ id: 6, actor: "pm", textBefore: "a", textAfter: "b", createdAt: at(0, 0) }), ...view.changes);
      return { status: 409, body: { code: "conflict", error: "conflict" } };
    };
    await pointerClick(undo());
    await waitFor(() => expect(rows()).toHaveLength(3));
    expect(screen.getByRole("alert")).toHaveTextContent("Couldn’t undo: Only the latest change can be undone");
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(rows()[0]).toMatch(/^Project manager edited the memory.*Undo$/);
    expect(reverts()).toEqual([5]);
  });

  it("drops the failure when the computer did it and only the answer was lost", async () => {
    await open();
    api.revertPersona = () => {
      view = undone(view);
      return FAILED;
    };
    await pointerClick(undo());
    await waitFor(() => expect(rows()[0]).toMatch(/^You undid a change/));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("ignores a press that began before another change took its place", async () => {
    const { rerender } = await open();
    view = viewOf(makePersonaChange({ id: 6, actor: "pm", textBefore: "a", textAfter: "b", createdAt: at(0, 0) }), ...view.changes);
    rerender(<Column rev={1} />);
    await waitFor(() => expect(rows()).toHaveLength(3));
    await pointerClick(undo());
    expect(reverts()).toEqual([]);
  });

  it.each([["offline", { readOnly: true }], ["archived", { archived: true }]])("keeps the list and changes nothing while %s", async (_name, props) => {
    await open(props);
    expect(rows()).toHaveLength(2);
    expect(undo()).toHaveAttribute("aria-disabled", "true");
    await pointerClick(undo());
    expect(reverts()).toEqual([]);
  });

  it("offers no second try once the computer is offline", async () => {
    api.revertPersona = () => FAILED;
    const { rerender } = await open();
    await pointerClick(undo());
    await screen.findByRole("button", { name: "Try again" });
    rerender(<Column readOnly />);
    expect(screen.getByRole("alert")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("keeps an answer that comes after Back, and one that comes after a switch away from the project", async () => {
    let answer!: () => void;
    api.revertPersona = () => new Promise((resolve) => {
      answer = () => resolve({ status: 200, body: { changed: true, persona: undone(view) } });
    });
    const { rerender } = await open();
    await pointerClick(undo());
    await waitFor(() => expect(reverts()).toEqual([5]));
    await userEvent.click(screen.getByRole("button", { name: "Back" }));
    await act(async () => answer());
    await waitFor(() => expect(screen.getByRole("group", { name: "History" })).toHaveTextContent("3"));

    await userEvent.click(within(screen.getByRole("group", { name: "History" })).getByRole("button"));
    await settled();
    await pointerClick(undo());
    await waitFor(() => expect(reverts()).toHaveLength(2));
    const other = viewOf(MODEL);
    api.getPersona = (id) => ({ status: 200, body: id === 2 ? { ...other, pmId: 2 } : view });
    rerender(<Column id={2} />);
    await waitFor(() => expect(rows()).toHaveLength(1));
    await act(async () => answer());
    expect(rows()).toHaveLength(1);
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
