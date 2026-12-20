import { render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { type Pm } from "../../shared/index.ts";
import { defaultLookOf } from "../../shared/slimes.ts";
import { LOCAL_DEVICE } from "../devices.ts";
import type { ConversationEntry } from "../selectors.ts";
import { makeMessage, makePm, makeProject } from "../test-utils.ts";
import { ProjectList, ProjectRow, type ProjectListProps } from "./ProjectList.tsx";

function entry(
  id: number,
  overrides: { name?: string; projectName?: string; archived?: boolean; pinnedAt?: number | null; text?: string; ts?: number } = {},
): ConversationEntry {
  const archived = overrides.archived ?? false;
  const pm: Pm = makePm({
    id,
    name: overrides.name ?? `PM ${id}`,
    archivedAt: archived ? Date.now() - 1_000 : null,
    ...(overrides.pinnedAt !== undefined ? { pinnedAt: overrides.pinnedAt } : {}),
  });
  return {
    id,
    name: pm.name,
    look: defaultLookOf(id),
    lastMessage: overrides.text
      ? makeMessage({ id: id * 10, conversationId: id, text: overrides.text, createdAt: overrides.ts ?? 500 })
      : null,
    lastAt: overrides.ts ?? id * 100,
    pm,
    project: makeProject({
      id,
      pmId: id,
      conversationId: id,
      name: overrides.projectName ?? `project-${id}`,
      status: archived ? "archived" : "active",
    }),
    folders: [],
  };
}

type ListProps = ProjectListProps;

function SearchableList(props: ListProps) {
  return <ProjectList {...props} />;
}

function renderList(overrides: Partial<ListProps> = {}) {
  const props: ListProps = {
    computer: { key: LOCAL_DEVICE, name: "MacBook Pro", status: "online" },
    entries: [],
    waiting: new Set(),
    asking: new Set(),
    readOnly: false,
    onSelect: vi.fn(),
    onNewPm: vi.fn(),
    onTogglePin: vi.fn(),
    ...overrides,
  };
  return { ...render(<SearchableList {...props} />), props };
}

describe("ProjectList", () => {
  it("shows the Pinned group above Project managers only when a PM is pinned", () => {
    const { rerender } = renderList({ entries: [entry(1, { name: "Alpha" })] });
    expect(screen.queryByRole("region", { name: "Pinned" })).toBeNull();
    expect(screen.getByRole("region", { name: "Project managers" })).toBeInTheDocument();

    rerender(
      <SearchableList
        computer={{ key: LOCAL_DEVICE, name: "MacBook Pro", status: "online" }}
        entries={[entry(1, { name: "Alpha" }), entry(2, { name: "Beta", pinnedAt: 100 })]}
        waiting={new Set()}
        asking={new Set()}
        readOnly={false}
        onSelect={vi.fn()}
        onNewPm={vi.fn()}
        onTogglePin={vi.fn()}
      />,
    );
    const regions = screen.getAllByRole("region");
    expect(regions.map((r) => r.getAttribute("aria-label"))).toEqual(["MacBook Pro", "Pinned", "Project managers"]);
  });

  it("lists pinned PMs by pin time and the rest by latest activity", () => {
    renderList({
      entries: [
        entry(1, { name: "Recent Unpinned" }),
        entry(2, { name: "Older Unpinned" }),
        entry(3, { name: "Pinned Second", pinnedAt: 200 }),
        entry(4, { name: "Pinned First", pinnedAt: 100 }),
      ],
    });
    const pinnedBtns = within(screen.getByRole("region", { name: "Pinned" })).getAllByRole("button", { name: /^Pinned (?:First|Second)$/ });
    expect(pinnedBtns.map((b) => b.textContent?.trim())).toEqual(["Pinned First", "Pinned Second"]);

    const activeBtns = within(screen.getByRole("region", { name: "Project managers" })).getAllByRole("button", { name: /^(?:Recent|Older) Unpinned$/ });
    expect(activeBtns.map((b) => b.textContent?.trim())).toEqual(["Recent Unpinned", "Older Unpinned"]);
  });

  it("keeps Archived collapsed until opened or searched", async () => {
    const user = userEvent.setup();
    renderList({
      entries: [entry(1, { name: "Live" }), entry(2, { name: "Old Work", archived: true })],
    });
    const toggle = screen.getByRole("button", { name: /Archived/ });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("button", { name: /^Old Work(?:\s+Deletes|\s*$)/ })).toBeNull();

    await user.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("button", { name: /^Old Work(?:\s+Deletes|\s*$)/ })).toBeInTheDocument();

    await user.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "false");

    await user.type(screen.getByRole("searchbox"), "Old");
    expect(screen.getByRole("button", { name: /^Old Work(?:\s+Deletes|\s*$)/ })).toBeInTheDocument();
    await user.clear(screen.getByRole("searchbox"));
    expect(screen.queryByRole("button", { name: /^Old Work(?:\s+Deletes|\s*$)/ })).toBeNull();
  });

  it("turns the Archived chevron instantly, without a transform transition", async () => {
    const user = userEvent.setup();
    renderList({ entries: [entry(1, { name: "Live" }), entry(2, { name: "Old Work", archived: true })] });
    const toggle = screen.getByRole("button", { name: /Archived/ });
    const chevron = toggle.querySelector("svg");
    expect(chevron).not.toBeNull();
    expect(chevron).not.toHaveClass("rotate-90");

    await user.click(toggle);
    expect(chevron).toHaveClass("rotate-90");
    expect(chevron?.getAttribute("class") ?? "").not.toMatch(/transition|animate/);
  });

  it.each(["asking", "waiting"])("uses the shared desktop attention color for %s", (state) => {
    render(<ProjectRow entry={entry(1)} deviceKey={LOCAL_DEVICE} pageLayout={false} active
      waiting={state === "waiting"} asking={state === "asking"} readOnly={false} onTogglePin={vi.fn()} onSelect={vi.fn()} />);
    const dot = screen.getByTestId("project-row-attention");
    expect(dot).toHaveAttribute("data-attention", state);
    expect(dot).toHaveClass("bg-attention");
  });

  it("keeps page names at one weight and preserves the amber ask and blue reply dots", () => {
    renderList({
      entries: [entry(1, { name: "Ask PM" }), entry(2, { name: "Wait PM" }), entry(3, { name: "Read PM", text: "Done." })],
      asking: new Set(["1"]),
      waiting: new Set(["2"]),
    });
    const activeBtn = screen.getByRole("button", { name: /^Ask PM\s+Needs You$/ });
    expect(activeBtn).not.toHaveAttribute("aria-current");
    expect(activeBtn.closest(".project-row")).not.toHaveClass("row-selected");
    expect(screen.getByRole("button", { name: /^Wait PM\s+Your turn$/ })).toBeInTheDocument();
    const readBtn = screen.getByRole("button", { name: "Read PM" });
    const nameClasses = ["Ask PM", "Wait PM", "Read PM"].map((name) => screen.getByText(name).className);
    expect(new Set(nameClasses).size).toBe(1);
    expect(within(readBtn).queryByText("Done.")).toBeNull();

    expect(within(activeBtn).getByTestId("project-row-attention")).toHaveAttribute("data-attention", "asking");
    expect(within(activeBtn).getByTestId("project-row-attention")).toHaveClass("bg-rail-warn");
    const waitBtn = screen.getByRole("button", { name: /^Wait PM\s+Your turn$/ });
    expect(within(waitBtn).getByTestId("project-row-attention")).toHaveClass("bg-attention");
    expect(within(readBtn).queryByTestId("project-row-attention")).toBeNull();
  });

  it("pins and unpins from the row shortcut and disables it while the computer is offline", async () => {
    const user = userEvent.setup();
    const onTogglePin = vi.fn();
    const { rerender } = renderList({
      entries: [entry(5, { name: "Docs" })],
      onTogglePin,
    });
    await user.click(screen.getByRole("button", { name: "Pin Docs" }));
    expect(onTogglePin).toHaveBeenCalledWith(5, true, LOCAL_DEVICE);

    rerender(
      <SearchableList
        computer={{ key: LOCAL_DEVICE, name: "MacBook Pro", status: "offline" }}
        entries={[entry(5, { name: "Docs", pinnedAt: 100 })]}
        waiting={new Set()}
        asking={new Set()}
        readOnly={true}
        onSelect={vi.fn()}
        onNewPm={vi.fn()}
        onTogglePin={onTogglePin}
      />,
    );
    const unpinBtn = screen.getByRole("button", { name: "Unpin Docs" });
    expect(unpinBtn).toBeDisabled();
    expect(unpinBtn.className).not.toContain("opacity-");
    expect(unpinBtn).toHaveClass("disabled:text-list-ink-disabled");
    expect(document.querySelector(".avatar-tile")).toBeNull();
  });

  it("keeps Pin as the row's only shortcut, leaving the name room; PM settings open from the conversation header", () => {
    const { container } = render(<ProjectRow entry={entry(7, { name: "API" })} deviceKey={LOCAL_DEVICE} pageLayout={false} active waiting={false} asking={false} readOnly={false} onTogglePin={vi.fn()} onSelect={vi.fn()} />);
    const shortcuts = container.querySelector(".row-shortcuts")!;
    expect(within(shortcuts as HTMLElement).getAllByRole("button").map((b) => b.getAttribute("aria-label"))).toEqual(["Pin API"]);
    expect(screen.queryByRole("button", { name: "API settings" })).toBeNull();
  });

  it("renders row shortcuts inside the hover-only class and nowhere else", () => {
    const { container } = render(<ProjectRow entry={entry(1, { name: "Alpha" })} deviceKey={LOCAL_DEVICE} pageLayout={false} active waiting={false} asking={false} readOnly={false} onTogglePin={vi.fn()} onSelect={vi.fn()} />);
    const shortcuts = container.querySelectorAll(".row-shortcuts");
    expect(shortcuts).toHaveLength(1);
    const pinBtn = screen.getByRole("button", { name: "Pin Alpha" });
    expect(pinBtn.closest(".row-shortcuts")).toBe(shortcuts[0]);
    const css = readFileSync("src/web/styles.css", "utf8");
    expect(css).toContain(".row-shortcuts");
    expect(css).toMatch(/@media\s*\(hover:\s*hover\)/);
  });

  it("constrains a long computer name in the header so it truncates before the New PM button in single and multi-computer layouts", () => {
    const longName = "Yuxin Zhang's MacBook Pro";
    const computers = [
      { key: LOCAL_DEVICE, name: longName, platform: "darwin", status: "online" as const, badge: 0, self: true },
      { key: "peer-1", name: "Tokyo Mini", platform: "darwin", status: "online" as const, badge: 0, self: false },
    ];
    const { props, rerender } = renderList({ computer: { key: LOCAL_DEVICE, name: longName, status: "online" } });

    const heading = screen.getByRole("heading", { name: longName });
    const desktopHeader = heading.closest("header")!;
    expect(heading.parentElement).toHaveClass("flex", "min-w-0", "flex-1", "items-center");
    expect(heading.parentElement).not.toHaveClass("-ml-1.5");
    expect(heading).toHaveClass("min-w-0", "truncate");
    expect(heading).toHaveAttribute("title", longName);
    expect(within(desktopHeader).getByRole("button", { name: "New project manager" })).toHaveClass("shrink-0");

    rerender(<ProjectList {...props} switcher={{ computers, onSelectComputer: vi.fn(), onManageComputers: vi.fn() }} />);
    const trigger = screen.getByRole("button", { name: `Switch computer (${longName})` });
    const header = trigger.closest("header")!;
    const wrapper = trigger.parentElement!;
    const label = within(trigger).getByText(longName);
    const chevron = trigger.querySelector("svg")!;
    const newPm = within(header).getByRole("button", { name: "New project manager" });

    expect(header).toHaveClass("flex", "min-w-0", "items-center", "justify-between");
    expect(wrapper).toHaveClass("flex", "min-w-0", "flex-1", "items-center", "-ml-1.5");
    expect(trigger).toHaveClass("flex", "max-w-full", "min-w-0", "touch-target");
    expect(trigger).not.toHaveClass("-mx-1.5");
    expect(label).toHaveClass("min-w-0", "truncate");
    expect(label).toHaveAttribute("title", longName);
    expect(chevron).toHaveClass("shrink-0");
    expect(newPm).toHaveClass("shrink-0");
  });

  it("filters by PM or project name and shows No matching conversations when nothing matches", async () => {
    const user = userEvent.setup();
    renderList({
      entries: [
        entry(1, { name: "Billing PM", projectName: "payments-api" }),
        entry(2, { name: "Web PM", projectName: "storefront" }),
      ],
    });
    const search = screen.getByRole("searchbox", { name: "Search conversations" });
    await user.type(search, "payments");
    expect(screen.getByRole("button", { name: "Billing PM" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Web PM" })).toBeNull();

    await user.clear(search);
    await user.type(search, "nonexistent");
    expect(screen.getByText("No matching conversations")).toBeInTheDocument();
  });
});
