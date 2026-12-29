import { PopoverTrigger } from "../../ui/popover.tsx";
import { ProjectMenu } from "./ProjectMenu.tsx";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { API_PATHS, type PersonaView } from "../../../shared/index.ts";
import type { InfoPage } from "../../info-rows.ts";
import { SETTLE_MS } from "../../limits.ts";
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
  const Pane = page ? ProfilePane : ProjectMenu;
  return (
    <Pane initial trigger={<PopoverTrigger asChild><button>Project</button></PopoverTrigger>} onFiles={() => props.onBrowseFolder?.(7)}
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

const row = (name: string) => name === "Fallback" ? screen.getByRole("menuitem", { name: /^Fallback/ }) : screen.getByRole("group", { name });
const button = (name: string) => screen.getByRole("menuitem", { name });
const open = async (props: Parameters<typeof Column>[0] = {}) => {
  const view = render(<Column {...props} />);
  await screen.findByText("Opus High");
  return view;
};
/** Confirmations and strips take no press that began in their first half second. */
const settled = () => act(() => new Promise((resolve) => setTimeout(resolve, SETTLE_MS)));
const ask = async (name: string) => {
  if (!screen.queryByRole("menuitem", { name })) await userEvent.click(screen.getByRole("button", { name: "Project" }));
  await userEvent.click(button(name));
  const dialog = await screen.findByRole("alertdialog", { name });
  await settled();
  return dialog;
};
const press = async (dialog: HTMLElement, name: string) => pointerClick(within(dialog).getByRole("button", { name }));
describe("Project menu", () => {
  it("shows a single archived folder as a fact", async () => {
    await open({ pm: makePm({ archivedAt: 1_000 }) });
    expect(screen.getByText("pay-gateway")).toBeVisible();
    expect(screen.queryByRole("menuitem", { name: /Folder/ })).toBeNull();
  });

  it.each([false, true])("lists every folder path without granting access on archive (archived %s)", async archived => {
    const calls = actions();
    const other = { ...FOLDER, id: 8, isMain: false, path: "/home/me/pay-support" };
    await open({ ...calls, pm: makePm({ archivedAt: archived ? 1_000 : null }), folders: [FOLDER, other] });
    await userEvent.click(screen.getByRole("menuitem", { name: /^Folders.*2/ }));
    const list = within(await screen.findByRole("region", { name: "Folders" }));
    for (const folder of [FOLDER, other]) {
      const label = list.getByText(folder.path);
      expect(label).toBeVisible();
      await userEvent.click(label);
      if (!archived) expect(calls.onBrowseFolder).toHaveBeenLastCalledWith(folder.id);
    }
    if (archived) {
      expect(list.queryAllByRole("button")).toHaveLength(0);
      expect(calls.onBrowseFolder).not.toHaveBeenCalled();
    }
  });

  it("shows the model as a fact and opens files from the folder row", async () => {
    const calls = actions();
    await open(calls);
    expect(screen.queryByRole("menuitem", { name: /Model/ })).toBeNull();
    await userEvent.click(screen.getByRole("menuitem", { name: /Folder/ }));
    expect(calls.onBrowseFolder).toHaveBeenCalledWith(7);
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

});
const posts = (path: RegExp) => api.callsTo("POST", path);
describe("Fallback", () => {
  const choose = async (name: string) => {
    await userEvent.click(row("Fallback"));
    await userEvent.click(await screen.findByRole("menuitemradio", { name }));
  };

  it("follows the default of the computer, leaves out the provider in use and saves on select", async () => {
    const view = await open({ defaultFallback: "codex" });
    await userEvent.click(row("Fallback"));
    const names = (await screen.findAllByRole("menuitemradio")).map((option) => option.textContent);
    expect(names.slice(0, 2)).toEqual(["Default (Codex)", "Off"]);
    expect(names).not.toContain("Claude Code");
    await userEvent.click(screen.getByRole("menuitemradio", { name: "Off" }));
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
    expect(screen.queryByRole("menuitem")).toBeNull();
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
    expect(button("New session")).toBeDisabled();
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

    await screen.findByText("Model");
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
    await userEvent.click(screen.getByRole("button", { name: "Project" }));
    await userEvent.click(button("Unpin"));
    expect(onTogglePin).toHaveBeenLastCalledWith(false);
    view.rerender(<Column onTogglePin={onTogglePin} pinned pinDisabled />);
    await userEvent.click(screen.getByRole("button", { name: "Project" }));
    await userEvent.click(button("Unpin"));
    expect(onTogglePin).toHaveBeenCalledTimes(2);
  });
});
