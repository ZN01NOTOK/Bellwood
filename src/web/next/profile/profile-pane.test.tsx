import { act, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { AGENT_VENDORS, API_PATHS, bundledModelCatalog, type PersonaView } from "../../../shared/index.ts";
import type { InfoPage } from "../../info-rows.ts";
import { SETTLE_MS } from "../../limits.ts";
import { ModelCatalogProvider } from "../../models.tsx";
import { queryClient } from "../../query-client.ts";
import { manageReads } from "../../read-cache.ts";
import { revokeReadScope } from "../../read-scope.ts";
import { pointerClick } from "../../test-pointer.ts";
import { FakeApi, makePersonaView, makePm, makeProject, makeSnapshot, makeTrigger } from "../../test-utils.ts";
import { ProfilePane } from "./index.tsx";

const NAME = "Payments";
const PERSONA = makePersonaView({ pmId: 1, vendor: "claude", model: "opus", effort: "high", memoryFileCount: 3, envKeyCount: 2, workerRoleCount: 3 });
const FOLDER = { id: 7, projectId: 1, path: "/home/me/pay-gateway", isMain: true, addedAt: 1_000, removedAt: null };
const FAILED = { status: 500, body: { code: "busy", error: "busy" } };

let api: FakeApi;
beforeEach(() => {
  api = new FakeApi(makeSnapshot({}));
  api.getPersona = () => ({ status: 200, body: PERSONA });
  api.install();
});
afterEach(() => {
  vi.restoreAllMocks();
});

type PaneProps = React.ComponentProps<typeof ProfilePane>;
const actions = () => ({
  onNavigate: vi.fn(),
  onClose: vi.fn(),
  onTogglePin: vi.fn(),
  onArchived: vi.fn(),
  onBrowseFolder: vi.fn(),
  onOpenCapabilities: vi.fn(),
  onManageProviders: vi.fn(),
});

/** The pane beside a conversation, on an address of its own. */
function Column({ start = null, ...props }: Partial<PaneProps> & { start?: InfoPage | null }) {
  const [page, setPage] = useState<InfoPage | null>(start);
  const [none] = useState(actions);
  const pm = props.pm ?? makePm({ name: NAME });
  return (
    <ProfilePane
      key={pm.id}
      pm={pm}
      project={makeProject()}
      folders={[FOLDER]}
      triggers={[makeTrigger()]}
      rev={0}
      renewing={false}
      readOnly={false}
      pinned={false}
      pinDisabled={false}
      defaultFallback="off"
      {...none}
      {...props}
      page={page}
      onNavigate={(next) => {
        props.onNavigate?.(next);
        setPage(next);
      }}
    />
  );
}

const row = (name: string) => screen.getByRole("group", { name });
const button = (name: string) => screen.getByRole("button", { name });
const open = async (props: Parameters<typeof Column>[0] = {}) => {
  const view = render(<Column {...props} />);
  await waitFor(() => expect(row("Model").textContent).not.toBe("Model"));
  return view;
};
/** Confirmations and strips take no press that began in their first half second. */
const settled = () => act(() => new Promise((resolve) => setTimeout(resolve, SETTLE_MS)));
const ask = async (name: string) => {
  await userEvent.click(button(name));
  const dialog = await screen.findByRole("alertdialog", { name });
  await settled();
  return dialog;
};
const press = async (dialog: HTMLElement, name: string) => pointerClick(within(dialog).getByRole("button", { name }));
const modelRow = () => within(row("Model")).getByRole("button");
const pick = async (name: string) => {
  await pointerClick(modelRow());
  await pointerClick(await screen.findByRole("menuitem", { name: /^Model: / }));
  await pointerClick(await screen.findByRole("menuitemradio", { name }));
};
const posts = (path: RegExp) => api.callsTo("POST", path);

describe("Profile home", () => {
  it("draws the rows of the original under its own header", async () => {
    await open();
    const pane = screen.getByRole("region", { name: NAME });
    expect(within(pane).getAllByRole("group").map((group) => group.textContent)).toEqual([
      "ModelOpus High", "FallbackDefault (Off)", "Folderpay-gateway", "Triggers1", expect.stringMatching(/^Capabilities/), "Memory4 files", "Worker roles3", "Environment2", "Worktree setupNone", "HistoryNone",
    ]);
    await waitFor(() => expect(row("Capabilities")).toHaveTextContent("Default"));
    for (const name of ["New session", "Pin", "Archive"]) expect(button(name)).toHaveAttribute("data-kind", "line");
    expect(within(pane).queryByRole("button", { name: "Back" })).toBeNull();
  });

  it("opens Files, Settings and the pages of the rows, and closes", async () => {
    const calls = actions();
    await open(calls);
    await userEvent.click(within(row("Folder")).getByRole("button"));
    expect(calls.onBrowseFolder).toHaveBeenCalledWith(FOLDER.id);
    await userEvent.click(within(row("Capabilities")).getByRole("button"));
    expect(calls.onOpenCapabilities).toHaveBeenCalledTimes(1);
    expect(calls.onNavigate).not.toHaveBeenCalled();
    await userEvent.click(button("Close"));
    expect(calls.onClose).toHaveBeenCalledTimes(1);
  });

  it.each(["Triggers", "Memory", "Worker roles", "Environment", "Worktree setup"])("opens %s, and Back returns the focus to its row", async (name) => {
    await open();
    within(row(name)).getByRole("button").focus();
    await userEvent.keyboard("{Enter}");
    const page = screen.getByRole("region", { name });
    expect(page).not.toHaveTextContent("Not ready yet");
    expect(button("Back")).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    expect(within(row(name)).getByRole("button")).toHaveFocus();
  });

  it("opens Settings from the old address of Capabilities once, and stays on the home", async () => {
    const calls = actions();
    const view = await open({ ...calls, start: "capabilities" });
    view.rerender(<Column {...calls} rev={1} />);
    expect(calls.onOpenCapabilities).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("region", { name: NAME })).toBeInTheDocument();
  });

  it("leaves no way to change an archived project, and does not send it to Settings", async () => {
    const calls = actions();
    await open({ ...calls, start: "capabilities", pm: makePm({ name: NAME, archivedAt: 1_000 }) });
    expect(calls.onOpenCapabilities).not.toHaveBeenCalled();
    expect(screen.queryByRole("group", { name: "Capabilities" })).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent("Archived");
    for (const name of ["New session", "Pin", "Archive"]) expect(screen.queryByRole("button", { name })).toBeNull();
    expect(within(row("Folder")).queryByRole("button")).toBeNull();
    expect(within(row("Model")).queryByRole("button")).toBeNull();
    expect(screen.getByRole("combobox", { name: "Fallback" })).toBeDisabled();
  });

  it("keeps what it showed when the computer goes offline, and changes nothing", async () => {
    const view = await open();
    view.rerender(<Column readOnly />);
    expect(row("Memory")).toHaveTextContent("4 files");
    expect(within(row("Model")).queryByRole("button")).toBeNull();
    expect(screen.getByRole("combobox", { name: "Fallback" })).toBeDisabled();
    for (const name of ["New session", "Pin", "Archive"]) {
      expect(button(name)).toHaveAttribute("aria-disabled", "true");
      await userEvent.click(button(name));
    }
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("says that it could not load, and tries again in place", async () => {
    api.getPersona = () => FAILED;
    render(<Column />);
    const again = await screen.findByRole("button", { name: "Try again" });
    expect(screen.getByRole("alert")).toHaveTextContent(`Couldn’t load ${NAME}`);
    expect(row("Model").textContent).toBe("Model");
    expect(button("New session")).toHaveAttribute("aria-disabled", "true");
    expect(button("Archive")).not.toHaveAttribute("aria-disabled");
    let answer!: (reply: { status: number; body: PersonaView }) => void;
    api.getPersona = () => new Promise((resolve) => {
      answer = resolve;
    });
    await settled();
    await pointerClick(again);
    await waitFor(() => expect(button("Try again")).toHaveAttribute("aria-busy", "true"));
    await act(async () => answer({ status: 200, body: PERSONA }));
    await waitFor(() => expect(row("Model")).toHaveTextContent("Opus High"));
  });

  it("names the rows before the profile is read, and what does not depend on it can be used", async () => {
    let answer!: (reply: { status: number; body: PersonaView }) => void;
    api.getPersona = () => new Promise((resolve) => {
      answer = resolve;
    });
    const calls = actions();
    render(<Column {...calls} />);
    expect(screen.getAllByRole("group").map((group) => group.textContent)).toEqual([
      "Model", "FallbackDefault (Off)", "Folderpay-gateway", "Triggers1", "Capabilities", "Memory", "Worker roles", "Environment", "Worktree setupNone", "History",
    ]);
    expect(within(row("Model")).queryByRole("button")).toBeNull();
    expect(button("New session")).toHaveAttribute("aria-disabled", "true");
    await userEvent.click(within(row("Folder")).getByRole("button"));
    expect(calls.onBrowseFolder).toHaveBeenCalledWith(FOLDER.id);
    await act(async () => answer({ status: 200, body: PERSONA }));
    await waitFor(() => expect(row("Model")).toHaveTextContent("Opus High"));
    expect(button("New session")).not.toHaveAttribute("aria-disabled");
  });

  it("reads the files of Memory beside the profile, and opens nothing until both are there", async () => {
    let answer!: (reply: { status: number; body: PersonaView }) => void;
    api.getPersona = () => new Promise((resolve) => {
      answer = resolve;
    });
    const tree = vi.spyOn(api, "getMemoryTree");
    render(<Column start="memory" />);
    await waitFor(() => expect(tree).toHaveBeenCalled());
    expect(within(row("MEMORY.md")).getByRole("button")).toHaveAttribute("aria-disabled", "true");
    expect(screen.queryByText("No memory yet")).toBeNull();
    await act(async () => answer({ status: 200, body: PERSONA }));
    await waitFor(() => expect(within(row("MEMORY.md")).getByRole("button")).not.toHaveAttribute("aria-disabled"));
  });

  it("clears the profile and a picked model when access ends", async () => {
    onTestFinished(manageReads(queryClient));
    await open();
    await pick("Sonnet");
    api.getPersona = () => ({ status: 403, body: { code: "forbidden", error: "forbidden" } });
    act(() => revokeReadScope({ kind: "project", device: "", pmId: 1, projectIds: [1], conversationIds: [2] }));
    await waitFor(() => expect(row("Model").textContent).toBe("Model"));
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
    expect(queryClient.getQueryData(["persona", "", 1])).toBeUndefined();
  });
});

describe("Model", () => {
  it.each(["Model", "Opus High"])("opens from the whole row, here on %s, and Escape returns the focus to it", async (text) => {
    await open();
    expect(modelRow()).toHaveAttribute("aria-expanded", "false");
    await pointerClick(within(row("Model")).getByText(text));
    expect(await screen.findByRole("dialog", { name: "Change model" })).toBeInTheDocument();
    expect(modelRow()).toHaveAttribute("aria-expanded", "true");
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(modelRow()).toHaveFocus();
    expect(api.callsTo("PUT", /persona/)).toHaveLength(0);
  });

  it("keeps an open picker and its draft when the computer goes offline", async () => {
    const view = await open();
    await pick("Sonnet");
    view.rerender(<Column readOnly />);
    expect(screen.getByRole("menuitem", { name: "Model: Sonnet" })).toBeInTheDocument();
    await pointerClick(button("Cancel"));
    await waitFor(() => expect(within(row("Model")).queryByRole("button")).toBeNull());
  });

  it("leads to the providers from one that is signed out", async () => {
    api.models = () => ({ status: 200, body: { catalogs: AGENT_VENDORS.map((vendor) => ({ ...bundledModelCatalog(vendor), source: "vendor", availability: "signed_out" })) } });
    const onManageProviders = vi.fn();
    render(<ModelCatalogProvider><Column onManageProviders={onManageProviders} /></ModelCatalogProvider>);
    await screen.findByRole("group", { name: "Model" });
    await pointerClick(modelRow());
    await pointerClick(await screen.findByRole("button", { name: "Sign in" }));
    expect(onManageProviders).toHaveBeenCalledTimes(1);
  });

  it("changes nothing until Save, shows what the server kept and returns the focus", async () => {
    api.putPersona = () => ({ status: 200, body: { changed: true, persona: { ...PERSONA, model: "sonnet" } } });
    await open();
    await pick("Sonnet");
    await pointerClick(button("Cancel"));
    expect(row("Model")).toHaveTextContent("Opus High");
    expect(api.callsTo("PUT", /persona/)).toHaveLength(0);
    await pick("Sonnet");
    api.getPersona = () => ({ status: 200, body: { ...PERSONA, model: "sonnet" } });
    await pointerClick(button("Save"));
    await waitFor(() => expect(row("Model")).toHaveTextContent("Sonnet High"));
    expect(api.callsTo("PUT", /persona/)[0]!.body).toEqual({ vendor: "claude", model: "sonnet", effort: "high" });
    await waitFor(() => expect(modelRow()).toHaveFocus());
  });

  it("keeps the pick and says why when it was not saved, and saves on the next press", async () => {
    api.putPersona = () => FAILED;
    await open();
    await pick("Sonnet");
    await pointerClick(button("Save"));
    expect(await screen.findByRole("alert")).toHaveTextContent("Not saved: Too busy right now. Try again shortly");
    expect(screen.getByRole("menuitem", { name: "Model: Sonnet" })).toBeInTheDocument();
    expect(row("Model")).toHaveTextContent("Opus High");
    api.putPersona = () => ({ status: 200, body: { changed: true, persona: { ...PERSONA, model: "sonnet" } } });
    await settled();
    await pointerClick(button("Save"));
    await waitFor(() => expect(row("Model")).toHaveTextContent("Sonnet High"));
  });

  it("does not let an older read take back a saved model", async () => {
    const view = await open();
    let late!: (reply: { status: number; body: PersonaView }) => void;
    api.getPersona = () => new Promise((resolve) => {
      late = resolve;
    });
    view.rerender(<Column rev={1} />);
    api.putPersona = () => ({ status: 200, body: { changed: true, persona: { ...PERSONA, model: "sonnet" } } });
    await pick("Sonnet");
    await pointerClick(button("Save"));
    await waitFor(() => expect(row("Model")).toHaveTextContent("Sonnet High"));
    await act(async () => late({ status: 200, body: PERSONA }));
    expect(row("Model")).toHaveTextContent("Sonnet High");
  });
});

describe("Fallback", () => {
  const choose = async (name: string) => {
    await userEvent.click(screen.getByRole("combobox", { name: "Fallback" }));
    await userEvent.click(await screen.findByRole("option", { name }));
  };

  it("follows the default of the computer, leaves out the provider in use and saves on select", async () => {
    const view = await open({ defaultFallback: "codex" });
    await userEvent.click(screen.getByRole("combobox", { name: "Fallback" }));
    const names = (await screen.findAllByRole("option")).map((option) => option.textContent);
    expect(names.slice(0, 2)).toEqual(["Default (Codex)", "Off"]);
    expect(names).not.toContain("Claude Code");
    await userEvent.click(screen.getByRole("option", { name: "Off" }));
    await waitFor(() => expect(api.callsTo("PUT", /fallback/)[0]!.body).toEqual({ vendor: "off" }));
    view.rerender(<Column defaultFallback="codex" pm={makePm({ name: NAME, fallback: "off" })} />);
    expect(row("Fallback")).toHaveTextContent("FallbackOff");
  });

  it("goes back to the saved value and says so in the row when it fails, until a pick works", async () => {
    api.putPmFallback = () => FAILED;
    await open();
    await choose("Codex");
    expect(await screen.findByRole("alert")).toHaveTextContent("Not saved: Too busy right now. Try again shortly");
    expect(row("Fallback")).toHaveTextContent("Default (Off)");
    api.putPmFallback = () => ({ status: 200, body: { pm: makePm({ fallback: "codex" }) } });
    await choose("Codex");
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  });

  it("sends two quick picks in order, so the last one stays", async () => {
    const answers: (() => void)[] = [];
    api.putPmFallback = (_pm, { vendor }) => new Promise((resolve) => {
      answers.push(() => resolve({ status: 200, body: { pm: makePm({ fallback: vendor }) } }));
    });
    await open();
    await choose("Codex");
    await choose("Off");
    expect(row("Fallback")).toHaveTextContent("FallbackOff");
    expect(answers).toHaveLength(1);
    await act(async () => answers[0]!());
    await waitFor(() => expect(answers).toHaveLength(2));
    expect(api.callsTo("PUT", /fallback/).map((call) => call.body)).toEqual([{ vendor: "codex" }, { vendor: "off" }]);
  });
});

describe("New session, Pin and Archive", () => {
  it("starts a new session only after the question, and returns the focus", async () => {
    await open();
    const path = new RegExp(API_PATHS.renewSession(1));
    let dialog = await ask("New session");
    expect(dialog).toHaveTextContent(`Start a new session? ${NAME} hands over its notes first, and your chat stays.`);
    expect(within(dialog).getByRole("button", { name: "Cancel" })).toHaveFocus();
    await press(dialog, "Cancel");
    expect(button("New session")).toHaveFocus();
    expect(posts(path)).toHaveLength(0);
    dialog = await ask("New session");
    await press(dialog, "New session");
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(posts(path)).toHaveLength(1);
  });

  it("says in the question that a session did not start, tries again, and forgets the failure once closed", async () => {
    api.renewSession = () => FAILED;
    await open();
    let dialog = await ask("New session");
    await press(dialog, "New session");
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Couldn’t start a new session: Too busy right now. Try again shortly");
    await settled();
    await press(dialog, "Close");
    dialog = await ask("New session");
    expect(within(dialog).queryByRole("alert")).toBeNull();
    await press(dialog, "New session");
    await within(dialog).findByRole("alert");
    api.renewSession = () => ({ status: 202, body: { handoverId: 9 } });
    await settled();
    await press(dialog, "Try again");
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  });

  it("offers no second session while one is on its way or the provider changes", async () => {
    const view = await open();
    view.rerender(<Column renewing />);
    expect(button("New session")).toHaveAttribute("aria-busy", "true");
    api.getPersona = () => ({ status: 200, body: { ...PERSONA, switchingToVendor: "codex" } });
    view.rerender(<Column rev={1} />);
    await waitFor(() => expect(button("New session")).toHaveAttribute("aria-disabled", "true"));
  });

  it("archives, and tells the column only while it still shows this project", async () => {
    const onArchived = vi.fn();
    let answer!: () => void;
    api.archivePm = () => new Promise((resolve) => {
      answer = () => resolve({ status: 200, body: { pm: makePm({ archivedAt: 1_000 }) } });
    });
    const view = await open({ onArchived });
    let dialog = await ask("Archive");
    expect(dialog).toHaveTextContent(`Archive ${NAME}? Everything it’s running stops. You can bring it back for 7 days.`);
    await press(dialog, "Archive");
    await waitFor(() => expect(posts(new RegExp(API_PATHS.archivePm(1)))).toHaveLength(1));
    view.rerender(<Column onArchived={onArchived} pm={makePm({ id: 2, name: "Blog" })} />);
    await act(async () => answer());
    expect(onArchived).not.toHaveBeenCalled();

    await screen.findByRole("group", { name: "Model" });
    dialog = await ask("Archive");
    await press(dialog, "Archive");
    await waitFor(() => expect(posts(new RegExp(API_PATHS.archivePm(2)))).toHaveLength(1));
    await act(async () => answer());
    await waitFor(() => expect(onArchived).toHaveBeenCalledTimes(1));
  });

  it.each(["the ledger", "the answer"])("tells the column once that it was archived when %s comes first", async (first) => {
    const onArchived = vi.fn();
    let answer!: () => void;
    api.archivePm = () => new Promise((resolve) => {
      answer = () => resolve({ status: 200, body: { pm: makePm({ archivedAt: 1_000 }) } });
    });
    const view = await open({ onArchived });
    await press(await ask("Archive"), "Archive");
    await waitFor(() => expect(posts(new RegExp(API_PATHS.archivePm(1)))).toHaveLength(1));
    const listed = () => view.rerender(<Column onArchived={onArchived} pm={makePm({ name: NAME, archivedAt: 1_000 })} />);
    if (first === "the ledger") listed();
    else await act(async () => answer());
    expect(onArchived).toHaveBeenCalledTimes(1);
    if (first === "the ledger") await act(async () => answer());
    else listed();
    expect(onArchived).toHaveBeenCalledTimes(1);
  });

  it("stays on a project that was archived elsewhere", async () => {
    const onArchived = vi.fn();
    const view = await open({ onArchived });
    view.rerender(<Column onArchived={onArchived} pm={makePm({ name: NAME, archivedAt: 1_000 })} />);
    expect(onArchived).not.toHaveBeenCalled();
  });

  it("keeps the question open when it could not archive", async () => {
    api.archivePm = () => FAILED;
    const onArchived = vi.fn();
    await open({ onArchived });
    const dialog = await ask("Archive");
    await press(dialog, "Archive");
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Not archived: Too busy right now. Try again shortly");
    expect(onArchived).not.toHaveBeenCalled();
  });

  it("pins and unpins, and waits while the pin cannot move", async () => {
    const onTogglePin = vi.fn();
    const view = await open({ onTogglePin });
    await userEvent.click(button("Pin"));
    expect(onTogglePin).toHaveBeenLastCalledWith(true);
    view.rerender(<Column onTogglePin={onTogglePin} pinned />);
    await userEvent.click(button("Unpin"));
    expect(onTogglePin).toHaveBeenLastCalledWith(false);
    view.rerender(<Column onTogglePin={onTogglePin} pinned pinDisabled />);
    await userEvent.click(button("Unpin"));
    expect(onTogglePin).toHaveBeenCalledTimes(2);
  });
});
