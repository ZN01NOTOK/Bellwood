import { render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { useState } from "react";
import { expect, it, vi } from "vitest";
import { AreaRoot } from "./area.tsx";
import { TargetButton, TargetIconButton } from "./button.tsx";
import { Confirm } from "./confirm.tsx";
import { TargetWindow } from "./dialog.tsx";
import { Menu, MenuItem } from "./menu.tsx";
import { Popover, PopoverTrigger, TargetPopoverContent } from "./popover.tsx";
import { TargetSelect } from "./select.tsx";
import { MoreHorizontal } from "./target-icons.ts";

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
  render(<AreaRoot area="workbench"><Confirm open verb="Archive" onConfirm={() => {}} onClose={() => {}}>It stops 2 workers.</Confirm></AreaRoot>);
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
