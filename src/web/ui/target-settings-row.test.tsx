import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { TargetSettingsRow } from "../components/SettingsList.tsx";
import { COPIED_RESET_MS, SETTLE_MS } from "../limits.ts";
import { TargetButton, TargetIconButton } from "./button.tsx";
import { TargetWindow } from "./dialog.tsx";
import { TargetField } from "./input.tsx";
import { Popover, PopoverTrigger, TargetPopoverContent } from "./popover.tsx";
import { GroupTitle } from "./row.tsx";
import { TargetSelect } from "./select.tsx";

afterEach(() => {
  vi.useRealTimers();
});

const select = (label: string, value: string) => <TargetSelect label={label} value={value} options={[{ value, label: value }]} onValueChange={() => {}} />;

it("opens its page from the whole row, and only from the name when the row has a control", async () => {
  const open = vi.fn();
  const more = vi.fn();
  const { rerender } = render(<TargetSettingsRow label="Codex" value="Signed out" onOpen={open} />);
  const row = screen.getByRole("button", { name: /Codex/ });
  expect(row).toHaveTextContent("Signed out");
  await userEvent.click(row);
  expect(open).toHaveBeenCalledTimes(1);
  rerender(<TargetSettingsRow label="Codex" value="Signed out" onOpen={open} control={<TargetIconButton aria-label="More for Codex" onClick={more} />} />);
  await userEvent.click(screen.getByRole("button", { name: "More for Codex" }));
  expect([open.mock.calls.length, more.mock.calls.length]).toEqual([1, 1]);
  expect(document.querySelector("button button")).toBeNull();
});

it("points onward only when the row opens a page or unfolds, not when it acts in place", async () => {
  const out = vi.fn();
  const arrows = (label: RegExp) => screen.getByRole("button", { name: label }).querySelectorAll("svg").length;
  render(
    <>
      <TargetSettingsRow label="Switch account" onOpen={() => {}} />
      <TargetSettingsRow label="Skills" expanded onOpen={() => {}} />
      <TargetSettingsRow label="Sign out" acts onOpen={out} />
    </>,
  );
  expect([arrows(/Switch account/), arrows(/Skills/), arrows(/Sign out/)]).toEqual([1, 1, 0]);
  await userEvent.click(screen.getByRole("button", { name: "Sign out" }));
  expect(out).toHaveBeenCalledTimes(1);
});

it("opens a popover from the whole row, points down either way and gets the focus back", async () => {
  const opened = vi.fn();
  const view = (busy: boolean) => (
    <Popover onOpenChange={opened}>
      <PopoverTrigger asChild><TargetSettingsRow label="Model" value="Opus" busy={busy} /></PopoverTrigger>
      <TargetPopoverContent aria-label="Change model">Models</TargetPopoverContent>
    </Popover>
  );
  const { rerender } = render(<><TargetSettingsRow label="Skills" expanded={false} onOpen={() => {}} />{view(true)}</>);
  const row = screen.getByRole("button", { name: /Model/ });
  const down = screen.getByRole("button", { name: "Skills" }).querySelector("svg")!.innerHTML;
  await userEvent.click(row);
  expect(opened).not.toHaveBeenCalled();
  rerender(<><TargetSettingsRow label="Skills" expanded={false} onOpen={() => {}} />{view(false)}</>);
  expect(row).toHaveAttribute("aria-expanded", "false");
  expect(row.querySelector(".t-set-turn svg")!.innerHTML).toBe(down);
  await userEvent.click(screen.getByText("Opus"));
  expect(screen.getByRole("dialog", { name: "Change model" })).toBeInTheDocument();
  expect(row).toHaveAttribute("aria-expanded", "true");
  expect(row.querySelector(".t-set-turn svg")!.innerHTML).toBe(down);
  await userEvent.keyboard("{Escape}");
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(row).toHaveFocus();
});

it("shows a check only after a copy that worked", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const copy = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  render(<TargetSettingsRow label="Key" value="sk-1" inlineAction={{ kind: "copy", label: "Copy key", onClick: copy }} />);
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Copy key" })));
  expect(screen.queryByRole("button", { name: "Done" })).not.toBeInTheDocument();
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Copy key" })));
  expect(screen.getByRole("button", { name: "Done" })).toBeInTheDocument();
  act(() => {
    vi.advanceTimersByTime(COPIED_RESET_MS);
  });
  expect(screen.getByRole("button", { name: "Copy key" })).toBeInTheDocument();
});

it("resets without touching the control beside it", async () => {
  const reset = vi.fn();
  const go = vi.fn();
  render(<TargetSettingsRow label="Web search" inlineAction={{ kind: "reset", label: "Reset Web search", onClick: reset }} control={<TargetButton onClick={go}>Go</TargetButton>} />);
  await userEvent.click(screen.getByRole("button", { name: "Reset Web search" }));
  expect([reset.mock.calls.length, go.mock.calls.length]).toEqual([1, 0]);
});

it("names each control of a table with its row and its visible heading", () => {
  render(
    <>
      <GroupTitle name="Project groups" columns={[{ id: "replies", label: "Replies" }, { id: "guests", label: "Guests can" }]} />
      <TargetSettingsRow label="Payments" columns={[{ headerId: "replies", control: select("Replies in Payments", "Mentions only") }, { headerId: "guests", control: select("Guests in Payments", "Ask") }]} />
    </>,
  );
  expect(screen.getByText("Guests can")).toBeVisible();
  const cell = screen.getByRole("group", { name: "Payments Guests can" });
  expect(within(cell).getAllByRole("combobox")).toHaveLength(1);
  expect(within(screen.getByRole("group", { name: "Payments Replies" })).getByRole("combobox")).toHaveTextContent("Mentions only");
});

it("says what is wrong under the row and ties it to the row", () => {
  render(<TargetSettingsRow label="Workspace" error="Couldn’t save the folder" />);
  expect(screen.getByRole("alert")).toHaveTextContent("Couldn’t save the folder");
  expect(screen.getByRole("group", { name: "Workspace" })).toHaveAccessibleDescription("Couldn’t save the folder");
});

it("stays a row between its neighbors while a field or a sentence takes its place", async () => {
  const leave = vi.fn();
  const answered = vi.fn();
  const { container } = render(
    <TargetWindow open onClose={leave} label="Settings">
      <TargetSettingsRow label="Studio Mac" swap={{ field: <TargetField aria-label="Computer name" error="Couldn’t rename Studio Mac" />, buttons: <TargetButton>Save</TargetButton>, onEscape: answered }} />
      <TargetSettingsRow label="Relay" swap={{ field: <TargetField aria-label="Relay URL" />, keepsLabel: true, buttons: <TargetButton>Default</TargetButton> }} />
      <TargetSettingsRow label="Is Tokyo showing 123 456?" swap={{ busy: true, buttons: <TargetButton>No</TargetButton> }} />
      <TargetSettingsRow label="Tokyo" />
    </TargetWindow>,
  );
  expect(container.ownerDocument.querySelectorAll(".t-set + .t-set")).toHaveLength(3);
  const renamed = screen.getByRole("group", { name: "Studio Mac" });
  expect(renamed).not.toHaveTextContent(/^Studio Mac/);
  expect(screen.getByRole("group", { name: "Relay" })).toHaveTextContent("Relay");
  expect(within(screen.getByRole("group", { name: /Is Tokyo/ })).getByRole("img", { name: "Loading" })).toBeInTheDocument();
  const field = screen.getByRole("textbox", { name: "Computer name" });
  field.focus();
  fireEvent.keyDown(field, { key: "Escape", isComposing: true });
  expect(answered).not.toHaveBeenCalled();
  await userEvent.keyboard("{Escape}");
  expect([answered.mock.calls.length, leave.mock.calls.length]).toEqual([1, 0]);
  screen.getByRole("textbox", { name: "Relay URL" }).focus();
  await userEvent.keyboard("{Escape}");
  expect([answered.mock.calls.length, leave.mock.calls.length]).toEqual([1, 1]);
});

it("does not open twice while it is busy, and waits with the loader before the name", async () => {
  const open = vi.fn();
  render(<TargetSettingsRow label="Switch account" busy onOpen={open} />);
  await userEvent.click(screen.getByRole("button", { name: /Switch account/ }));
  expect(open).not.toHaveBeenCalled();
  expect(screen.getByRole("img", { name: "Loading" })).toBeInTheDocument();
});

it("only goes gray and takes no press while something else runs", async () => {
  const open = vi.fn();
  const row = (off: boolean) => <TargetSettingsRow label="Switch account" value="Lin" off={off} onOpen={open} />;
  const { rerender } = render(row(false));
  const button = screen.getByRole("button", { name: /Switch account/ });
  const before = button.innerHTML;
  rerender(row(true));
  expect(button).toHaveAttribute("aria-disabled", "true");
  expect(button.innerHTML).toBe(before);
  await userEvent.click(button);
  expect(open).not.toHaveBeenCalled();
});

it("leaves the way out of a question open while something else runs", async () => {
  const answers = { onConfirm: vi.fn(), onCancel: vi.fn() };
  render(<TargetSettingsRow label="Sign out" question={{ id: "1", text: "Sign out of Codex?", verb: "Sign out", off: true, ...answers }} />);
  const verb = screen.getByRole("button", { name: "Sign out" });
  expect(verb).toHaveAttribute("aria-disabled", "true");
  expect(verb).not.toHaveAttribute("aria-busy");
  await userEvent.click(verb);
  await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(answers.onConfirm).not.toHaveBeenCalled();
  await waitFor(() => {
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(answers.onCancel).toHaveBeenCalled();
  });
});

function SignOut({ onOut, onClose }: { onOut: () => void; onClose: () => void }) {
  const [asks, setAsks] = useState(false);
  return (
    <TargetWindow open label="Settings" width="settings" onClose={onClose}>
      <TargetSettingsRow label="Sign out" acts onOpen={() => setAsks(true)} question={asks ? { id: "sign-out:codex", text: "Sign out of Codex?", verb: "Sign out", onConfirm: onOut, onCancel: () => setAsks(false) } : null} />
    </TargetWindow>
  );
}

it("asks in the place of the row, starts on Cancel, and Escape goes back to the row and not out of the window", async () => {
  const out = vi.fn();
  const close = vi.fn();
  render(<SignOut onOut={out} onClose={close} />);
  await userEvent.click(screen.getByRole("button", { name: "Sign out" }));
  const question = screen.getByRole("group", { name: "Sign out of Codex?" });
  expect(within(question).getByRole("button", { name: "Cancel" })).toHaveFocus();
  fireEvent.click(within(question).getByRole("button", { name: "Sign out" }));
  expect(out).not.toHaveBeenCalled();
  await userEvent.keyboard("{Escape}");
  expect(screen.queryByRole("group", { name: "Sign out of Codex?" })).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Sign out" })).toHaveFocus();
  expect(close).not.toHaveBeenCalled();
  await userEvent.keyboard("{Escape}");
  expect(close).toHaveBeenCalledTimes(1);
});

it("runs the verb once the question has stood still", () => {
  vi.useFakeTimers({ toFake: ["performance"] });
  const out = vi.fn();
  render(<TargetSettingsRow label="Sign out" question={{ id: "sign-out:codex", text: "Sign out of Codex?", verb: "Sign out", onConfirm: out, onCancel: () => {} }} />);
  vi.advanceTimersByTime(SETTLE_MS);
  fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
  expect(out).toHaveBeenCalledTimes(1);
});
