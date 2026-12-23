import { act, fireEvent, render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { useState } from "react";
import { expect, it, vi } from "vitest";
import { AreaRoot } from "./area.tsx";
import { TargetButton, TargetIconButton } from "./button.tsx";
import { Confirm } from "./confirm.tsx";
import { TargetWindow } from "./dialog.tsx";
import { Menu, MenuChoice, MenuItem } from "./menu.tsx";
import { Popover, PopoverTrigger, TargetPopoverContent } from "./popover.tsx";
import { TargetSelect } from "./select.tsx";
import { MoreHorizontal } from "./target-icons.ts";

function queued(...keys: string[]) {
  for (const key of keys) {
    fireEvent.keyDown(document.activeElement!, { key });
    fireEvent.keyUp(document.activeElement!, { key });
  }
}

it("cycles by initial, searches a phrase and clears the search when the menu closes", async () => {
  const pick = vi.fn();
  render(
    <Menu trigger={<TargetButton>More</TargetButton>}>
      {["Rename", "Move here", "Move there", "Mute"].map((name) => (
        <MenuItem key={name} name={name} disabled={name === "Mute"} onSelect={() => pick(name)} />
      ))}
    </Menu>,
  );
  const trigger = screen.getByRole("button", { name: "More" });
  trigger.focus();
  await userEvent.keyboard("{Enter}");
  queued("m", "o", "v", "e", " ", "t");
  expect(screen.getByRole("menuitem", { name: "Move there" })).toHaveFocus();
  expect(pick).not.toHaveBeenCalled();
  await userEvent.keyboard("{Escape}");
  expect(trigger).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  queued("m", "m");
  expect(screen.getByRole("menuitem", { name: "Move there" })).toHaveFocus();
  queued("m");
  expect(screen.getByRole("menuitem", { name: "Move here" })).toHaveFocus();
  await userEvent.click(screen.getByRole("menuitem", { name: "Mute" }));
  expect(pick).not.toHaveBeenCalled();
  await userEvent.click(screen.getByRole("menuitem", { name: "Rename" }));
  expect(pick).toHaveBeenCalledExactlyOnceWith("Rename");
});

it.each([
  { keys: ["ArrowUp", "Enter"], expected: "Move" },
  { keys: ["ArrowUp", " "], expected: "Move" },
  { keys: ["m", "Enter"], expected: "Move" },
  { keys: ["ArrowDown", "Enter"], expected: "Rename" },
  { keys: ["Home", "ArrowDown", "ArrowUp", "Enter"], expected: "Rename" },
  { keys: ["PageUp", "PageDown", "ArrowUp", "Enter"], expected: "Move" },
])("routes queued $keys to the intended menu row and its callback", async ({ keys, expected }) => {
  const pick = vi.fn();
  const click = vi.fn();
  render(
    <Menu trigger={<TargetButton>More</TargetButton>}>
      <MenuItem name="Rename" onSelect={() => pick("Rename")} />
      <MenuChoice name="Move" checked={false} onSelect={() => pick("Move")} />
      <MenuItem name="Mute" disabled onSelect={() => pick("Mute")} />
      <MenuItem name="Disconnect" onSelect={() => pick("Disconnect")} />
    </Menu>,
  );
  const trigger = screen.getByRole("button", { name: "More" });
  trigger.focus();
  await userEvent.keyboard("{Enter}");
  const last = screen.getByRole("menuitem", { name: "Disconnect" });
  last.focus();
  screen.getByRole("menu").addEventListener("click", (event) => click(event.target), true);
  const target = screen.getByRole(expected === "Move" ? "menuitemradio" : "menuitem", { name: expected });
  queued(...keys);
  expect(click).toHaveBeenCalledExactlyOnceWith(target);
  expect(pick).toHaveBeenCalledExactlyOnceWith(expected);
});

it.each([
  { keys: ["ArrowUp", "Enter"], expected: "Blue" },
  { keys: ["b", "Enter"], expected: "Blue" },
  { keys: ["ArrowDown", "Enter"], expected: "Dark" },
  { keys: ["Home", "ArrowDown", " "], expected: "Blue" },
])("routes queued $keys to the intended select value without wrapping", async ({ keys, expected }) => {
  const pick = vi.fn();
  const options = ["Auto", "Blue", "Brick", "Dark"].map((label) => ({ label, value: label, disabled: label === "Brick" }));
  render(<TargetSelect label="Theme" value="Auto" options={options} onValueChange={pick} />);
  await userEvent.click(screen.getByRole("combobox"));
  screen.getByRole("option", { name: "Dark" }).focus();
  queued(...keys);
  expect(pick).toHaveBeenCalledExactlyOnceWith(expected);
});

function Popups() {
  return (
    <>
      <TargetSelect label="Theme" value="" options={[{ value: "", label: "Match system" }, { value: "dark", label: "Dark" }]} onValueChange={() => {}} />
      <Menu trigger={<TargetIconButton aria-label="More"><MoreHorizontal /></TargetIconButton>}><MenuItem name="Rename" onSelect={() => {}} /></Menu>
      <Popover><PopoverTrigger asChild><TargetButton>Usage</TargetButton></PopoverTrigger><TargetPopoverContent aria-label="Usage">84%</TargetPopoverContent></Popover>
    </>
  );
}

const POPUPS = [
  ["a list", () => screen.getByRole("combobox", { name: "Theme" }), () => screen.getByRole("listbox")],
  ["a menu", () => screen.getByRole("button", { name: "More" }), () => screen.getByRole("menu")],
  ["a popover", () => screen.getByRole("button", { name: "Usage" }), () => screen.getByRole("dialog", { name: "Usage" })],
] as const;

it.each(POPUPS)("marks %s with the area that it was opened in, although it is drawn at the end of the page", async (_name, trigger, popup) => {
  const { container } = render(<AreaRoot area="settings"><Popups /></AreaRoot>);
  await userEvent.click(trigger());
  expect(container.contains(popup())).toBe(false);
  expect(popup()).toHaveAttribute("data-look", "new");
  expect(popup()).toHaveAttribute("data-area", "settings");
});

it.each(POPUPS)("leaves %s without a mark outside the new desktop", async (_name, trigger, popup) => {
  render(<Popups />);
  await userEvent.click(trigger());
  expect(popup()).not.toHaveAttribute("data-look");
  expect(popup()).not.toHaveAttribute("data-area");
});

it("marks a window and its scrim", () => {
  render(<AreaRoot area="workbench"><Confirm id="archive:shop" open verb="Archive" onConfirm={() => {}} onClose={() => {}}>It stops 2 workers.</Confirm></AreaRoot>);
  expect(screen.getByRole("alertdialog")).toHaveAttribute("data-area", "workbench");
  expect(document.querySelector(".t-scrim")).toHaveAttribute("data-look", "new");
});

it.each(POPUPS)("closes %s with the first Escape and the window under it with the second", async (_name, trigger, popup) => {
  const close = vi.fn();
  render(<AreaRoot area="settings"><TargetWindow open label="Settings" width="settings" side={<nav>General</nav>} onClose={close}><Popups /></TargetWindow></AreaRoot>);
  await userEvent.click(trigger());
  const shown = popup();
  await userEvent.keyboard("{Escape}");
  expect(shown).not.toBeInTheDocument();
  expect(close).not.toHaveBeenCalled();
  expect(trigger()).toHaveFocus();
  await userEvent.keyboard("{Escape}");
  expect(close).toHaveBeenCalledTimes(1);
});

it("goes back from a window that has the focus itself to its last control, and lets a popup in it keep its own keys", async () => {
  render(
    <TargetWindow open label="Settings" onClose={() => {}}>
      <TargetButton>First</TargetButton>
      <Popups />
      <TargetButton>Last</TargetButton>
      <button type="button" disabled>Off</button>
      <button type="button" tabIndex={-1}>Not a stop</button>
    </TargetWindow>,
  );
  const shown = screen.getByRole("dialog", { name: "Settings" });
  act(() => shown.focus());
  await userEvent.tab({ shift: true });
  expect(screen.getByRole("button", { name: "Last" })).toHaveFocus();
  await userEvent.tab({ shift: true });
  expect(screen.getByRole("button", { name: "Usage" })).toHaveFocus();
  act(() => shown.focus());
  await userEvent.tab();
  expect(screen.getByRole("button", { name: "First" })).toHaveFocus();
  await userEvent.click(screen.getByRole("button", { name: "Usage" }));
  act(() => screen.getByRole("dialog", { name: "Usage" }).focus());
  await userEvent.tab({ shift: true });
  expect(screen.getByRole("button", { name: "Last" })).not.toHaveFocus();
});

it("keeps the focus in a window that has nothing to go to", async () => {
  render(<TargetWindow open label="Busy" locked onClose={() => {}}>Saving</TargetWindow>);
  await userEvent.tab({ shift: true });
  expect(screen.getByRole("dialog", { name: "Busy" })).toHaveFocus();
});

it("chooses the empty value, shows its label, and keeps one that is gone from the list", async () => {
  const change = vi.fn();
  const Theme = () => {
    const [value, setValue] = useState("sepia");
    return <TargetSelect label="Theme" value={value} options={[{ value: "", label: "Match system" }, { value: "dark", label: "Dark", end: "Offline", disabled: true }]} onValueChange={(next) => { change(next); setValue(next); }} />;
  };
  render(<Theme />);
  const trigger = screen.getByRole("combobox", { name: "Theme" });
  expect(trigger).toHaveTextContent("sepia");
  await userEvent.click(trigger);
  expect(screen.getByRole("option", { name: /Dark/ })).toHaveAttribute("aria-disabled", "true");
  await userEvent.click(screen.getByRole("option", { name: "Match system" }));
  expect(change).toHaveBeenCalledExactlyOnceWith("");
  expect(trigger).toHaveTextContent("Match system");
});
