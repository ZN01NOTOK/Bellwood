import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SETTLE_MS } from "../limits.ts";
import { Question } from "./question.tsx";
import { PermissionStrip, Strip } from "./strip.tsx";

const LONG = SETTLE_MS * 2;
const pass = (ms: number) => act(() => {
  vi.advanceTimersByTime(ms);
});
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const down = (name: string | RegExp, init: object = {}) => fireEvent.pointerDown(button(name), { button: 0, pointerType: "mouse", isPrimary: true, ...init });
/** What a mouse or a finger ends with. */
const up = (name: string | RegExp) => fireEvent.click(button(name), { detail: 1 });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance", "Date"], now: 0 });
});
afterEach(() => {
  vi.useRealTimers();
});

describe("a question judges a press by where and when it began", () => {
  const answer = vi.fn();
  const ask = (id = "q1", answers = ["One minute", "Ten minutes"]) => <Question id={id} text="How long is it cached?" answers={answers} onAnswer={answer} />;
  beforeEach(() => answer.mockClear());

  it("takes a press that began after half a second, however long it lasts", () => {
    render(ask());
    pass(SETTLE_MS);
    down(/One minute/);
    pass(LONG);
    up(/One minute/);
    expect(answer).toHaveBeenCalledExactlyOnceWith("One minute");
  });

  it.each([40, SETTLE_MS - 1])("ignores a press that began %i ms after the question came, even when it is held", (began) => {
    render(ask());
    pass(began);
    down(/One minute/);
    pass(LONG);
    up(/One minute/);
    expect(answer).not.toHaveBeenCalled();
  });

  it("ignores a press that began on the question before, with the same words under the pointer", () => {
    const { rerender } = render(ask());
    pass(LONG);
    down(/One minute/);
    rerender(ask("q2"));
    pass(LONG);
    up(/One minute/);
    expect(answer).not.toHaveBeenCalled();
  });

  it("ignores a press that began on another answer or outside the question", () => {
    render(<><button type="button">Outside</button>{ask()}</>);
    pass(LONG);
    down(/One minute/);
    up(/Ten minutes/);
    down("Outside");
    up(/Ten minutes/);
    expect(answer).not.toHaveBeenCalled();
  });

  it("ignores a press that the browser took over for a scroll, and other buttons of the mouse", () => {
    render(ask());
    pass(LONG);
    down(/One minute/, { pointerType: "touch" });
    fireEvent.pointerCancel(button(/One minute/));
    up(/One minute/);
    down(/One minute/, { button: 2 });
    up(/One minute/);
    expect(answer).not.toHaveBeenCalled();
  });

  it("takes one press of Enter and none of its repeats", () => {
    const { rerender } = render(ask());
    pass(LONG);
    fireEvent.keyDown(button(/One minute/), { key: "Enter" });
    fireEvent.click(button(/One minute/), { detail: 0 });
    expect(answer).toHaveBeenCalledTimes(1);
    rerender(ask("q2"));
    pass(LONG);
    expect(fireEvent.keyDown(button(/One minute/), { key: "Enter", repeat: true })).toBe(false);
    expect(answer).toHaveBeenCalledTimes(1);
  });

  it("does not let Space go up on an answer when it went down before the answer had the focus", () => {
    render(ask());
    pass(LONG);
    expect(fireEvent.keyUp(button(/One minute/), { key: " " })).toBe(false);
    fireEvent.keyDown(button(/One minute/), { key: " " });
    expect(fireEvent.keyUp(button(/One minute/), { key: " " })).toBe(true);
  });

  it("takes a click from assistive technology, which has no press of its own", () => {
    render(ask());
    fireEvent.click(button(/One minute/));
    expect(answer).not.toHaveBeenCalled();
    pass(SETTLE_MS);
    fireEvent.click(button(/One minute/));
    expect(answer).toHaveBeenCalledTimes(1);
  });
});

describe("a strip and a permission use the same rule", () => {
  it("does not dismiss the notice that took the place of another one", () => {
    const close = vi.fn();
    const strip = (id: string, text: string) => <Strip id={id} onDismiss={close}>{text}</Strip>;
    const { rerender } = render(strip("send-1", "Not sent"));
    pass(LONG);
    down("Dismiss");
    rerender(strip("sign-in", "Claude Code is signed out"));
    up("Dismiss");
    pass(40);
    down("Dismiss");
    up("Dismiss");
    expect(close).not.toHaveBeenCalled();
    pass(SETTLE_MS);
    down("Dismiss");
    up("Dismiss");
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("starts again when the action of the same notice changes", () => {
    const run = vi.fn();
    const strip = (label: string) => <Strip id="work-1" action={{ label, onClick: run }}>Codex stopped</Strip>;
    const { rerender } = render(strip("Continue"));
    pass(LONG);
    rerender(strip("Start over"));
    down("Start over");
    up("Start over");
    expect(run).not.toHaveBeenCalled();
  });

  it("neither allows nor denies the next request with a press meant for the last one", () => {
    const allow = vi.fn();
    const deny = vi.fn();
    const strip = (id: string) => <PermissionStrip id={id} deny={{ label: "Deny", onClick: deny }} allow={{ label: "Allow", onClick: allow }}>Run a command?</PermissionStrip>;
    const { rerender } = render(strip("p1"));
    pass(LONG);
    down("Allow");
    rerender(strip("p2"));
    pass(LONG);
    up("Allow");
    rerender(strip("p3"));
    down("Deny");
    pass(LONG);
    up("Deny");
    expect([allow.mock.calls.length, deny.mock.calls.length]).toEqual([0, 0]);
    down("Deny");
    up("Deny");
    down("Allow");
    up("Allow");
    expect([allow.mock.calls.length, deny.mock.calls.length]).toEqual([1, 1]);
  });
});
