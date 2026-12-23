import { act, fireEvent, render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ANSWERED_NOTICE_MS, SETTLE_MS, TOAST_MS } from "../limits.ts";
import { pointerClick } from "../test-pointer.ts";
import { TargetButton } from "./button.tsx";
import { Confirm } from "./confirm.tsx";
import { FormDialog, FormLine } from "./form-dialog.tsx";
import { Question, type QuestionProps } from "./question.tsx";
import { PermissionStrip, Strip } from "./strip.tsx";
import { Toast } from "./toast.tsx";

const pass = (ms: number) => {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
};
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const press = (name: string | RegExp) => fireEvent.click(button(name));

describe("with a clock", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const ask = (props: Partial<QuestionProps> = {}) => <Question id="q1" text="How long is it cached?" answers={["One minute", "Ten minutes"]} recommended="One minute" onAnswer={() => {}} {...props} />;

  it("takes no answer in the first half second, and starts again for the next question", () => {
    const answer = vi.fn();
    const { rerender } = render(ask({ onAnswer: answer }));
    pass(SETTLE_MS - 1);
    press(/Ten minutes/);
    expect(answer).not.toHaveBeenCalled();
    pass(1);
    press(/Ten minutes/);
    expect(answer).toHaveBeenCalledExactlyOnceWith("Ten minutes");
    rerender(ask({ id: "q2", onAnswer: answer }));
    press(/One minute/);
    expect(answer).toHaveBeenCalledTimes(1);
    pass(SETTLE_MS);
    press(/One minute/);
    expect(answer).toHaveBeenLastCalledWith("One minute");
  });

  it("takes one answer while it is on its way", () => {
    const answer = vi.fn();
    render(ask({ onAnswer: answer, sending: "Ten minutes" }));
    pass(SETTLE_MS);
    press(/One minute/);
    press(/Ten minutes/);
    expect(answer).not.toHaveBeenCalled();
    expect(screen.getByRole("img", { name: "Sending" })).toBeInTheDocument();
  });

  it("puts the error in place of the question, with a way to try again and a way back", () => {
    const retry = vi.fn();
    const back = vi.fn();
    render(ask({ error: "The answer was not sent", onRetry: retry, onDismissError: back }));
    expect(screen.getByRole("alert")).toHaveTextContent("The answer was not sent");
    expect(screen.queryByText("How long is it cached?")).not.toBeInTheDocument();
    pass(SETTLE_MS);
    press("Try again");
    press("Dismiss");
    expect(retry).toHaveBeenCalledTimes(1);
    expect(back).toHaveBeenCalledTimes(1);
  });

  it("only folds on the cross and on Escape, and never answers", () => {
    const fold = vi.fn();
    const answer = vi.fn();
    render(ask({ onFold: fold, onAnswer: answer }));
    press("Not now");
    expect(fold).not.toHaveBeenCalled();
    fireEvent.keyDown(screen.getByRole("group", { name: "Question" }), { key: "Escape" });
    expect(fold).toHaveBeenCalledTimes(1);
    pass(SETTLE_MS);
    press("Not now");
    expect(fold).toHaveBeenCalledTimes(2);
    expect(answer).not.toHaveBeenCalled();
  });

  it("says it was answered elsewhere, and stays while the pointer is on it", () => {
    const gone = vi.fn();
    render(ask({ answeredElsewhere: true, onGone: gone }));
    const box = screen.getByRole("group", { name: "Question" });
    expect(screen.getByRole("status")).toHaveTextContent("Already answered");
    fireEvent.pointerEnter(box);
    pass(ANSWERED_NOTICE_MS);
    expect(gone).not.toHaveBeenCalled();
    fireEvent.pointerLeave(box);
    expect(gone).toHaveBeenCalledTimes(1);
  });

  it("takes the focus only when you opened it, and gives it back", () => {
    const view = (open: boolean, takeFocus: boolean) => <><button type="button">1 waiting</button>{open && ask({ takeFocus })}</>;
    const { rerender } = render(view(false, false));
    const opener = screen.getByRole("button", { name: "1 waiting" });
    opener.focus();
    rerender(view(true, false));
    expect(opener).toHaveFocus();
    rerender(view(false, true));
    rerender(view(true, true));
    expect(screen.getByRole("group", { name: "Question" })).toHaveFocus();
    rerender(view(false, true));
    expect(opener).toHaveFocus();
  });

  it("goes through several questions and stops at both ends", () => {
    const go = vi.fn();
    render(ask({ pages: { at: 1, of: 3, onGo: go } }));
    expect(screen.getByRole("button", { name: "Previous question" })).toBeDisabled();
    press("Next question");
    expect(go).not.toHaveBeenCalled();
    pass(SETTLE_MS);
    press("Next question");
    expect(go).toHaveBeenCalledExactlyOnceWith(2);
  });

  it("takes no permission in the first half second, nor a second one while busy", () => {
    const allow = vi.fn();
    const deny = vi.fn();
    const strip = (busy: boolean) => <PermissionStrip id="p1" deny={{ label: "Deny", onClick: deny }} allow={{ label: "Allow", onClick: allow, busy }}>Run a command?</PermissionStrip>;
    const { rerender } = render(strip(false));
    press("Allow");
    expect(allow).not.toHaveBeenCalled();
    pass(SETTLE_MS);
    press("Allow");
    expect(allow).toHaveBeenCalledTimes(1);
    rerender(strip(true));
    press("Deny");
    press(/Allow/);
    expect(allow).toHaveBeenCalledTimes(1);
    expect(deny).not.toHaveBeenCalled();
  });

  it("takes away only the toast of something done, and waits while you are on it", () => {
    const left = { done: vi.fn(), error: vi.fn(), busy: vi.fn() };
    render(<><Toast id="t1" kind="done" onDismiss={left.done}>Saved</Toast><Toast id="t2" kind="error" onDismiss={left.error}>Not saved</Toast><Toast id="t3" kind="busy" onDismiss={left.busy}>Saving</Toast></>);
    const done = screen.getByText("Saved").closest("[role='status']")!;
    fireEvent.pointerEnter(done);
    pass(TOAST_MS * 2);
    expect(left.done).not.toHaveBeenCalled();
    fireEvent.pointerLeave(done);
    pass(TOAST_MS);
    expect(left.done).toHaveBeenCalledTimes(1);
    expect(left.error).not.toHaveBeenCalled();
    expect(left.busy).not.toHaveBeenCalled();
    press("Dismiss");
    expect(left.error).toHaveBeenCalledTimes(1);
  });

  it("gives each toast its own time, and a new render or verb no more of it", () => {
    const left = vi.fn();
    const toast = (id: string, undo?: string) => <Toast id={id} kind="done" {...(undo ? { action: { label: undo, onClick: () => {} } } : {})} onDismiss={() => left(id)}>Saved</Toast>;
    const { rerender } = render(toast("t1", "Undo"));
    pass(TOAST_MS - 1);
    rerender(toast("t2", "Undo"));
    pass(TOAST_MS - 1);
    expect(left).not.toHaveBeenCalled();
    rerender(toast("t2", "Restore"));
    pass(1);
    expect(left).toHaveBeenCalledExactlyOnceWith("t2");
    act(() => button("Restore").focus());
    rerender(toast("t3"));
    pass(TOAST_MS);
    expect(left).toHaveBeenLastCalledWith("t3");
  });

  describe("a toast you are on in two ways", () => {
    const left = vi.fn();
    const toast = (id = "t1", undo = true) => <Toast id={id} kind="done" {...(undo ? { action: { label: "Undo", onClick: () => {} } } : {})} onDismiss={() => left(id)}>Saved</Toast>;
    const box = () => screen.getByRole("status");
    const ways = {
      pointer: { come: () => fireEvent.pointerOver(box()), go: () => fireEvent.pointerLeave(box()) },
      focus: { come: () => act(() => button("Undo").focus()), go: () => act(() => button("Undo").blur()) },
    };
    beforeEach(() => left.mockClear());

    it.each([["pointer", "focus"], ["focus", "pointer"]] as const)("waits until the %s and then the %s are gone, and gives its full time again", (first, last) => {
      render(toast());
      pass(TOAST_MS - 1);
      ways[last].come();
      ways[first].come();
      ways[first].go();
      pass(TOAST_MS * 2);
      expect(left).not.toHaveBeenCalled();
      ways[last].go();
      pass(TOAST_MS - 1);
      expect(left).not.toHaveBeenCalled();
      pass(1);
      expect(left).toHaveBeenCalledTimes(1);
    });

    it("waits for neither when another one takes its place", () => {
      const { rerender } = render(toast());
      ways.pointer.come();
      ways.focus.come();
      rerender(toast("t2"));
      pass(TOAST_MS);
      expect(left).toHaveBeenCalledExactlyOnceWith("t2");
    });

    it("does not wait for a focus that went away with its button", () => {
      const { rerender } = render(toast());
      ways.focus.come();
      rerender(toast("t1", false));
      pass(TOAST_MS);
      expect(left).toHaveBeenCalledTimes(1);
    });
  });

  it("runs the action of a strip and closes it with the cross, once it has stood still", () => {
    const sign = vi.fn();
    const close = vi.fn();
    render(<Strip id="signed-out" action={{ label: "Sign in", onClick: sign }} onDismiss={close}>Claude Code is signed out</Strip>);
    press("Sign in");
    press("Dismiss");
    expect([sign.mock.calls.length, close.mock.calls.length]).toEqual([0, 0]);
    pass(SETTLE_MS);
    press("Sign in");
    press("Dismiss");
    expect([sign.mock.calls.length, close.mock.calls.length]).toEqual([1, 1]);
  });
});

function Ending({ busy = false, error = null, onConfirm }: { busy?: boolean; error?: string | null; onConfirm: () => void }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <TargetButton onClick={() => setOpen(true)}>Open</TargetButton>
      <Confirm id="archive:shop" open={open} verb="Archive" busy={busy} error={error} onConfirm={onConfirm} onClose={() => setOpen(false)}>It stops 2 workers.</Confirm>
    </>
  );
}

it("starts a confirmation on the way out and gives the focus back", async () => {
  const confirm = vi.fn();
  render(<Ending onConfirm={confirm} />);
  screen.getByRole("button", { name: "Open" }).focus();
  await userEvent.keyboard("{Enter}");
  expect(screen.getByRole("alertdialog", { name: "Archive" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Open" })).toHaveFocus();
  expect(confirm).not.toHaveBeenCalled();
  await userEvent.keyboard("{Enter}");
  await userEvent.tab();
  await userEvent.keyboard("{Enter}");
  expect(confirm).toHaveBeenCalledTimes(1);
});

it("stays while it is busy, then says what failed", async () => {
  const confirm = vi.fn();
  const { rerender } = render(<Ending onConfirm={confirm} />);
  await pointerClick(screen.getByRole("button", { name: "Open" }));
  rerender(<Ending busy onConfirm={confirm} />);
  await userEvent.keyboard("{Escape}");
  await pointerClick(screen.getByRole("button", { name: "Cancel" }));
  await pointerClick(screen.getByRole("button", { name: /Archive/ }));
  expect(screen.getByRole("alertdialog")).toBeInTheDocument();
  expect(confirm).not.toHaveBeenCalled();
  rerender(<Ending error="It was not archived" onConfirm={confirm} />);
  expect(screen.getByRole("alert")).toHaveTextContent("It was not archived");
  await pointerClick(screen.getByRole("button", { name: "Try again" }));
  expect(confirm).toHaveBeenCalledTimes(1);
  await pointerClick(screen.getByRole("button", { name: "Close" }));
  expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
});

function Creating({ busy = false, error = null, onSubmit }: { busy?: boolean; error?: string | null; onSubmit: (name: string) => void }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  return (
    <>
      <TargetButton onClick={() => setOpen(true)}>New project</TargetButton>
      <FormDialog open={open} title="New project" ready={name !== ""} busy={busy} error={error} onSubmit={() => onSubmit(name)} onClose={() => setOpen(false)}>
        <FormLine label="Name" value={name} onChange={(event) => setName(event.target.value)} />
        <FormLine tall label="Notes" />
      </FormDialog>
    </>
  );
}

it("fills in and creates from the keyboard, only when it is ready", async () => {
  const submit = vi.fn();
  render(<Creating onSubmit={submit} />);
  screen.getByRole("button", { name: "New project" }).focus();
  await userEvent.keyboard("{Enter}");
  const name = screen.getByRole("textbox", { name: "Name" });
  expect(name).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  expect(submit).not.toHaveBeenCalled();
  await userEvent.keyboard("shop{Enter}");
  expect(submit).toHaveBeenCalledExactlyOnceWith("shop");
  await userEvent.type(screen.getByRole("textbox", { name: "Notes" }), "a{Enter}b");
  expect(submit).toHaveBeenCalledTimes(1);
  await userEvent.keyboard("{Control>}{Enter}{/Control}");
  expect(submit).toHaveBeenCalledTimes(2);
  await userEvent.keyboard("{Escape}");
  expect(screen.getByRole("button", { name: "New project" })).toHaveFocus();
});

it("locks a form while it creates and keeps what you wrote when it fails", async () => {
  const submit = vi.fn();
  const { rerender } = render(<Creating onSubmit={submit} />);
  await userEvent.click(screen.getByRole("button", { name: "New project" }));
  await userEvent.keyboard("shop");
  rerender(<Creating busy onSubmit={submit} />);
  expect(screen.getByRole("textbox", { name: "Name" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "Close" })).toBeDisabled();
  await userEvent.click(screen.getByRole("button", { name: /Create/ }));
  await userEvent.keyboard("{Escape}");
  expect(screen.getByRole("dialog")).toBeInTheDocument();
  expect(submit).not.toHaveBeenCalled();
  rerender(<Creating error="That folder is already a project" onSubmit={submit} />);
  expect(screen.getByRole("alert")).toHaveTextContent("That folder is already a project");
  expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("shop");
});
