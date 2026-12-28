import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { SETTLE_MS } from "../limits.ts";
import { pointerClick } from "../test-pointer.ts";
import { Badge } from "./badge.tsx";
import { TargetButton, TargetIconButton } from "./button.tsx";
import { Chip } from "./chip.tsx";
import { TargetCollapsible } from "./collapsible.tsx";
import { Empty, EndBar, LoadFailed } from "./empty.tsx";
import { Loader } from "./loader.tsx";
import { CommandList, commandListProps, Menu, MenuBranch, MenuBranches, MenuChoice, MenuItem, moveCommand } from "./menu.tsx";
import { ChecklistRow, FailedRow, GroupTitle, QuietLine, Row, TargetFileCard } from "./row.tsx";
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
  expect(screen.getByText("Only shown")).toBeInTheDocument();
});

it("keeps the line of a failed read while it is read again, and takes no second press", async () => {
  const again = vi.fn();
  const { rerender } = render(<FailedRow name="Couldn’t load more" onRetry={again} />);
  const button = screen.getByRole("button", { name: "Try again" });
  await userEvent.click(button);
  rerender(<FailedRow name="Couldn’t load more" busy onRetry={again} />);
  await userEvent.click(button);
  expect(again).toHaveBeenCalledTimes(1);
  expect(button).toHaveFocus();
  expect(screen.getByText("Couldn’t load more")).toBeInTheDocument();
});

it("marks finished work with the same check as a finished step", () => {
  const { container } = render(<>
    <GroupTitle name="History" />
    <Row name="#18 Reproduce the charge" state="done" end="13:26" />
    <Row name="#16 Cache in the database" state="error" end="Gave up" />
    <Row name="#15 Ended without a report" end="Yesterday" />
    <ChecklistRow state="done">Reproduce the charge</ChecklistRow>
  </>);
  const [history, step] = screen.getAllByRole("img", { name: "Done" });
  expect(history!.outerHTML).toBe(step!.outerHTML);
  expect([...container.querySelectorAll("[data-mark]")].map((mark) => mark.getAttribute("data-mark"))).toEqual(["done", "error", "done"]);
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
  await userEvent.keyboard("{Enter}");
  expect(screen.getByRole("menuitem", { name: "Copy link" })).toHaveFocus();
  expect(screen.getByRole("menuitemradio", { name: "High" })).toHaveAttribute("aria-checked", "true");
  await userEvent.keyboard("{ArrowDown}");
  expect(screen.getByRole("menuitemradio", { name: "Low" })).toHaveFocus();
  await userEvent.keyboard("{End}");
  await userEvent.keyboard("{ArrowDown}");
  expect(screen.getByRole("menuitem", { name: "Copy link" })).toHaveFocus();
  await userEvent.keyboard("{Escape}");
  expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  expect(chip).toHaveFocus();
  expect(pick).not.toHaveBeenCalled();
  await userEvent.keyboard("{Enter}");
  await userEvent.keyboard("{End}");
  await userEvent.keyboard("{Enter}");
  expect(pick).toHaveBeenCalledExactlyOnceWith("high");
  expect(chip).toHaveFocus();
});

it("opens the choices of a row beside it at the checked one, and goes back to the row", async () => {
  const pick = vi.fn();
  const view = (off = false) => (
    <MenuBranches label="Settings">
      <MenuBranch name="Alpha" value="One">
        <MenuChoice name="Zero" checked={false} onSelect={() => pick("zero")} />
        <MenuChoice name="One" checked onSelect={() => pick("one")} />
        <MenuChoice name="Two" checked={false} disabled onSelect={() => pick("two")} />
        <MenuChoice name="Three" checked={false} onSelect={() => pick("three")} />
      </MenuBranch>
      <MenuBranch name="Beta" disabled>{null}</MenuBranch>
      <MenuBranch name="Gamma" disabled={off}><MenuItem name="Do it" onSelect={() => pick("do")} /></MenuBranch>
    </MenuBranches>
  );
  const { rerender } = render(view());
  const alpha = screen.getByRole("menuitem", { name: "Alpha: One" });
  alpha.focus();
  await userEvent.keyboard("{ArrowRight}");
  expect(screen.getByRole("menuitemradio", { name: "One" })).toHaveFocus();
  await userEvent.keyboard("{ArrowDown}{Enter}");
  expect(pick.mock.calls).toEqual([["three"]]);
  await waitFor(() => expect(alpha).toHaveFocus());
  await userEvent.keyboard("{ArrowDown}");
  const gamma = screen.getByRole("menuitem", { name: "Gamma" });
  expect(gamma).toHaveFocus();
  await userEvent.keyboard("{ArrowRight}");
  expect(screen.getByRole("menuitem", { name: "Do it" })).toBeInTheDocument();
  rerender(view(true));
  expect(screen.queryByRole("menuitem", { name: "Do it" })).not.toBeInTheDocument();
  rerender(view());
  expect(screen.queryByRole("menuitem", { name: "Do it" })).not.toBeInTheDocument();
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
  await pointerClick(second);
  expect(pick.mock.calls).toEqual([["two"], ["two"]]);
  expect(box).toHaveFocus();
  expect(moveCommand([], null, "ArrowDown")).toBeNull();
  expect(moveCommand(items, null, "ArrowUp")).toBe("two");
  expect(moveCommand(items, "one", "a")).toBeNull();
});

it("accepts assistive clicks but does not spend another pointer's command press", () => {
  const pick = vi.fn();
  render(<CommandList label="Commands" items={[{ id: "one", name: "One" }]} active="one" onActive={() => {}} onPick={pick} />);
  const row = screen.getByRole("option");
  const mouse = { pointerId: 1, pointerType: "mouse", button: 0 };
  expect(fireEvent.pointerDown(row, mouse)).toBe(false);
  fireEvent.pointerUp(row, mouse);
  const click = (pointerId: number) => fireEvent(row, new PointerEvent("click", { ...mouse, pointerId, detail: 1, bubbles: true }));
  click(0);
  expect(pick).not.toHaveBeenCalled();
  click(1);
  expect(pick).toHaveBeenCalledExactlyOnceWith("one");
  fireEvent.click(row, { detail: 0 });
  expect(pick.mock.calls).toEqual([["one"], ["one"]]);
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

it("runs the one action of an end bar, once it has stood still", () => {
  vi.useFakeTimers({ toFake: ["performance"] });
  const open = vi.fn();
  render(<EndBar id="archived" action={{ label: "Unarchive", onClick: open }}>This conversation is archived</EndBar>);
  const button = screen.getByRole("button", { name: "Unarchive" });
  fireEvent.click(button);
  expect(open).not.toHaveBeenCalled();
  vi.advanceTimersByTime(SETTLE_MS);
  fireEvent.click(button);
  expect(open).toHaveBeenCalledTimes(1);
});

it("folds the rows under a group title and says what it folds", async () => {
  const Group = () => {
    const [open, setOpen] = useState(true);
    return <TargetCollapsible name="Done" open={open} onOpenChange={setOpen}><Row name="Fix the login" /></TargetCollapsible>;
  };
  render(<Group />);
  const title = screen.getByRole("button", { name: "Done" });
  expect(document.getElementById(title.getAttribute("aria-controls")!)).toHaveTextContent("Fix the login");
  await userEvent.click(title);
  expect(title).toHaveAttribute("aria-expanded", "false");
  expect(screen.queryByText("Fix the login")).not.toBeInTheDocument();
});

it("opens and removes a file with two buttons side by side, and shows its upload", async () => {
  const open = vi.fn();
  const remove = vi.fn();
  const { rerender } = render(<TargetFileCard kind="attachment" name="plan.md" onOpen={open} onRemove={remove} />);
  await userEvent.click(screen.getByRole("button", { name: "Remove plan.md" }));
  expect([open.mock.calls.length, remove.mock.calls.length]).toEqual([0, 1]);
  await userEvent.click(screen.getByRole("button", { name: "plan.md" }));
  expect(open).toHaveBeenCalledTimes(1);
  rerender(<TargetFileCard kind="attachment" name="plan.md" busy onRemove={remove} />);
  expect(screen.getByRole("img", { name: "Uploading" })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "plan.md" })).not.toBeInTheDocument();
});

it("shows what runs now and what a checklist still needs", () => {
  render(<><QuietLine working time="12s" onOpen={() => {}}>Running tests</QuietLine><QuietLine expanded onOpen={() => {}}>Worked for 3m</QuietLine><ChecklistRow state="done">Read the code</ChecklistRow><ChecklistRow state="now">Add a test</ChecklistRow><ChecklistRow>Ship it</ChecklistRow></>);
  expect(screen.getByRole("button", { name: /Running tests\s*12s/ })).not.toHaveAttribute("aria-expanded");
  expect(screen.getByRole("button", { name: "Worked for 3m" })).toHaveAttribute("aria-expanded", "true");
  expect([...document.querySelectorAll(".status-shimmer")].map((words) => words.firstChild?.textContent)).toEqual(["Running tests"]);
  expect(screen.getByRole("img", { name: "Done" }).parentElement).toHaveTextContent("Read the code");
  expect(screen.getAllByRole("img", { name: "Not done" }).map((mark) => mark.parentElement!.textContent)).toEqual(["Add a test", "Ship it"]);
  expect([...document.querySelectorAll('[aria-current="step"]')].map((row) => row.textContent)).toEqual(["Add a test"]);
});
