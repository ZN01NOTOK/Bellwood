import { act, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { Badge } from "./badge.tsx";
import { TargetButton, TargetIconButton } from "./button.tsx";
import { Chip } from "./chip.tsx";
import { Empty, EndBar, LoadFailed } from "./empty.tsx";
import { Loader } from "./loader.tsx";
import { ChoiceList, CommandList, commandListProps, Menu, MenuChoice, MenuItem, moveCommand } from "./menu.tsx";
import { GroupTitle, Row } from "./row.tsx";
import { TargetSwitch } from "./switch.tsx";
import { Folder, Plus } from "./target-icons.ts";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("shows no badge at zero and stops counting at 99", () => {
  const { container, rerender } = render(<Badge count={0} />);
  expect(container).toBeEmptyDOMElement();
  rerender(<Badge count={99} aria-label="99 things need you" />);
  expect(screen.getByLabelText("99 things need you")).toHaveTextContent("99");
  rerender(<Badge count={240} />);
  expect(container).toHaveTextContent("99+");
});

it("names what is loading, on its own and in a page", () => {
  render(<><Loader label="Sending" /><Loader size="page" /></>);
  expect(screen.getByRole("img", { name: "Sending" })).toBeInTheDocument();
  expect(screen.getByRole("img", { name: "Loading" })).toHaveAttribute("data-size", "page");
});

it("opens a row from the mouse and the keyboard, but never while it is off", async () => {
  const open = vi.fn();
  const archive = vi.fn();
  const row = (disabled: boolean) => (
    <Row name="Fix the login page" state="working" selected disabled={disabled} onClick={open} actions={<TargetIconButton aria-label="Archive" onClick={archive}><Plus /></TargetIconButton>} />
  );
  const { rerender } = render(row(false));
  const main = screen.getByRole("button", { name: /Fix the login page/ });
  expect(main).toHaveAttribute("aria-current", "true");
  await userEvent.click(main);
  await userEvent.keyboard("{Enter}");
  expect(open).toHaveBeenCalledTimes(2);
  await userEvent.tab();
  expect(screen.getByRole("button", { name: "Archive" })).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  expect(archive).toHaveBeenCalledTimes(1);
  expect(open).toHaveBeenCalledTimes(2);
  rerender(row(true));
  await userEvent.click(main);
  expect(main).toHaveAttribute("aria-disabled", "true");
  expect(open).toHaveBeenCalledTimes(2);
});

it("shows a row without onClick as text", () => {
  render(<Row name="Only shown" end="2h" />);
  expect(screen.queryByRole("button")).not.toBeInTheDocument();
  expect(screen.getByText("Only shown")).toHaveAttribute("title", "Only shown");
});

it("folds a group and says whether it is open", async () => {
  function Group() {
    const [open, setOpen] = useState(true);
    return <GroupTitle name="Pinned" open={open} onToggle={() => setOpen(!open)} action={<TargetIconButton aria-label="New project"><Plus /></TargetIconButton>} />;
  }
  render(<Group />);
  const title = screen.getByRole("button", { name: "Pinned" });
  expect(title).toHaveAttribute("aria-expanded", "true");
  title.focus();
  await userEvent.keyboard("{Enter}");
  expect(title).toHaveAttribute("aria-expanded", "false");
  await userEvent.click(screen.getByRole("button", { name: "New project" }));
  expect(title).toHaveAttribute("aria-expanded", "false");
});

it("keeps the name and the focus of a busy button, and takes no second click", async () => {
  const save = vi.fn();
  const { rerender } = render(<TargetButton onClick={save}>Save</TargetButton>);
  const button = screen.getByRole("button", { name: "Save" });
  await userEvent.click(button);
  rerender(<TargetButton busy onClick={save}>Save</TargetButton>);
  await userEvent.click(button);
  await userEvent.keyboard("{Enter}");
  expect(save).toHaveBeenCalledTimes(1);
  expect(button).toHaveFocus();
  expect(button).toHaveAccessibleName(expect.stringContaining("Save"));
});

it("does not turn a busy switch", async () => {
  const change = vi.fn();
  const { rerender } = render(<TargetSwitch aria-label="Notify me" checked={false} onCheckedChange={change} />);
  const control = screen.getByRole("switch", { name: "Notify me" });
  await userEvent.click(control);
  expect(change).toHaveBeenCalledExactlyOnceWith(true);
  rerender(<TargetSwitch aria-label="Notify me" checked={false} busy onCheckedChange={change} />);
  await userEvent.click(control);
  expect(change).toHaveBeenCalledTimes(1);
});

async function key(name: string) {
  await userEvent.keyboard(name);
  // Radix moves the focus in a timer of its own.
  await act(() => new Promise((resolve) => setTimeout(resolve, 5)));
}

it("walks a menu with the keyboard and gives the focus back", async () => {
  const pick = vi.fn();
  render(
    <Menu trigger={<Chip icon={Folder}>agent-hub</Chip>}>
      <MenuItem name="Copy link" onSelect={() => pick("copy")} />
      <MenuItem name="Open folder" end="Not on this computer" disabled onSelect={() => pick("folder")} />
      <MenuChoice name="Low" checked={false} onSelect={() => pick("low")} />
      <MenuChoice name="High" checked onSelect={() => pick("high")} />
    </Menu>,
  );
  const chip = screen.getByRole("button", { name: "agent-hub" });
  chip.focus();
  await key("{Enter}");
  expect(screen.getByRole("menuitem", { name: "Copy link" })).toHaveFocus();
  expect(screen.getByRole("menuitemradio", { name: "High" })).toHaveAttribute("aria-checked", "true");
  await key("{ArrowDown}");
  expect(screen.getByRole("menuitemradio", { name: "Low" })).toHaveFocus();
  await key("{End}");
  await key("{ArrowDown}");
  expect(screen.getByRole("menuitem", { name: "Copy link" })).toHaveFocus();
  await key("{Escape}");
  expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  expect(chip).toHaveFocus();
  expect(pick).not.toHaveBeenCalled();
  await key("{Enter}");
  await key("{End}");
  await key("{Enter}");
  expect(pick).toHaveBeenCalledExactlyOnceWith("high");
  expect(chip).toHaveFocus();
});

it("moves through a choice list, skips what is off and picks with Enter", async () => {
  const pick = vi.fn();
  const items = [{ id: "a", name: "Alpha" }, { id: "b", name: "Beta", end: "Not signed in", disabled: true }, { id: "c", name: "Gamma" }, { id: "m", name: "Manage", action: true }];
  const { rerender } = render(<ChoiceList autoFocus label="Provider" items={items} value="a" onPick={pick} />);
  expect(screen.getByRole("menuitemradio", { name: "Alpha" })).toHaveFocus();
  await userEvent.keyboard("{ArrowDown}");
  expect(screen.getByRole("menuitemradio", { name: "Gamma" })).toHaveFocus();
  await userEvent.keyboard("{Enter}{End}{Enter}{ArrowDown}");
  expect(pick.mock.calls).toEqual([["c"], ["m"]]);
  expect(screen.getByRole("menuitemradio", { name: "Alpha" })).toHaveFocus();
  await userEvent.click(screen.getByRole("menuitemradio", { name: /Beta/ }));
  rerender(<ChoiceList disabled label="Provider" items={items} value="a" onPick={pick} />);
  await userEvent.click(screen.getByRole("menuitemradio", { name: "Gamma" }));
  expect(pick).toHaveBeenCalledTimes(2);
});

it("keeps the focus in the text box while a command list moves", async () => {
  const pick = vi.fn();
  const items = [{ id: "one", name: "one.md" }, { id: "two", name: "two.md" }];
  function Box() {
    const [active, setActive] = useState<string | null>("one");
    return (
      <>
        <input
          aria-label="Message"
          {...commandListProps("files", active)}
          onKeyDown={(event) => {
            const next = moveCommand(items, active, event.key);
            if (next !== null) setActive(next);
            if (event.key === "Enter" && active !== null) pick(active);
          }}
        />
        <CommandList id="files" label="Files" items={items} active={active} onActive={setActive} onPick={pick} />
      </>
    );
  }
  render(<Box />);
  const box = screen.getByRole("combobox", { name: "Message" });
  box.focus();
  await userEvent.keyboard("{ArrowDown}");
  const second = screen.getByRole("option", { name: "two.md" });
  expect(second).toHaveAttribute("aria-selected", "true");
  expect(box).toHaveAttribute("aria-activedescendant", second.id);
  await userEvent.keyboard("{Enter}{ArrowDown}");
  expect(screen.getByRole("option", { name: "one.md" })).toHaveAttribute("aria-selected", "true");
  await userEvent.click(second);
  expect(pick.mock.calls).toEqual([["two"], ["two"]]);
  expect(box).toHaveFocus();
  expect(moveCommand([], null, "ArrowDown")).toBeNull();
  expect(moveCommand(items, null, "ArrowUp")).toBe("two");
  expect(moveCommand(items, "one", "a")).toBeNull();
});

it("says when a command list has no match", () => {
  render(<CommandList label="Files" items={[]} active={null} onActive={() => {}} onPick={() => {}} />);
  expect(screen.getByRole("status")).toHaveTextContent("No matches");
});

it("tells an empty view from one that failed, and tries again once at a time", async () => {
  const retry = vi.fn();
  const { rerender } = render(<><Empty icon={Folder}>Nothing needs you</Empty><LoadFailed onRetry={retry}>Could not load the files</LoadFailed></>);
  expect(screen.getByRole("status")).toHaveTextContent("Nothing needs you");
  const failed = screen.getByRole("alert");
  await userEvent.click(within(failed).getByRole("button", { name: "Try again" }));
  rerender(<LoadFailed busy onRetry={retry}>Could not load the files</LoadFailed>);
  await userEvent.click(screen.getByRole("button", { name: /Try again/ }));
  expect(retry).toHaveBeenCalledTimes(1);
});

it("runs the one action of an end bar", async () => {
  const open = vi.fn();
  render(<EndBar action={{ label: "Unarchive", onClick: open }}>This conversation is archived</EndBar>);
  await userEvent.click(screen.getByRole("button", { name: "Unarchive" }));
  expect(open).toHaveBeenCalledTimes(1);
});
