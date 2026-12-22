import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { AskCard } from "./components/AskCard.tsx";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function setup(mobile = true) {
  vi.useFakeTimers();
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: mobile && query.includes("coarse") }));
  const answer = vi.fn(async () => {});
  const card = { question: "Which copies?", options: ["Keep both copies", "Delete one", "Delete both copies"], answered: false };
  render(<AskCard card={card} messageId={1} files={[]} deliverables={[]} onAnswerAsk={answer} />);
  const keep = screen.getByRole("button", { name: /Keep both/ });
  const remove = screen.getByRole("button", { name: /Delete both/ });
  const rect = vi.spyOn(keep.closest("[data-ask-card]")!, "getBoundingClientRect");
  const move = (top: number) => rect.mockReturnValue(new DOMRect(0, top, 360, 300));
  const advance = (ms: number) => vi.advanceTimersByTime(ms);
  const tap = async (button: HTMLElement, hold = 0) => {
    fireEvent.pointerDown(button);
    advance(hold);
    fireEvent.pointerUp(button);
    await act(async () => { fireEvent.click(button, { detail: 1 }); });
  };
  return { answer, keep, remove, move, advance, tap };
}

it("ignores taps at the old Keep position until 500 ms after the last shift of the same mobile question", async () => {
  const { answer, keep, remove, move, advance, tap } = setup();
  advance(800);
  move(-44);
  advance(400);
  move(-88);
  advance(240);
  await tap(remove);
  advance(259);
  await tap(remove, 700);
  expect(answer).not.toHaveBeenCalled();
  await tap(keep);
  expect(answer).toHaveBeenCalledExactlyOnceWith(1, expect.objectContaining({ choice: "Keep both copies" }));
});

it("accepts a fresh press exactly 500 ms after a scroll even after repeated taps", async () => {
  const { answer, keep, remove, move, advance, tap } = setup();
  advance(800);
  move(90);
  await tap(remove);
  advance(499);
  await tap(remove);
  expect(answer).not.toHaveBeenCalled();
  advance(1);
  await tap(keep);
  expect(answer).toHaveBeenCalledOnce();
});

it("rejects movement during a press, including a scroll away and back", async () => {
  const { answer, keep, remove, move, advance, tap } = setup();
  move(80);
  advance(800);
  fireEvent.pointerDown(remove);
  move(120);
  advance(80);
  move(80);
  advance(800);
  fireEvent.pointerUp(remove);
  await act(async () => { fireEvent.click(remove, { detail: 1 }); });
  expect(answer).not.toHaveBeenCalled();
  await tap(keep);
  expect(answer).toHaveBeenCalledOnce();
});

it("guards the mobile note button while keeping non-pointer activation available", async () => {
  const { answer, tap } = setup();
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "Keep both" } });
  const send = screen.getByRole("button", { name: "Send" });
  await tap(send, 600);
  expect(answer).not.toHaveBeenCalled();
  await act(async () => { fireEvent.click(send, { detail: 0 }); });
  expect(answer).toHaveBeenCalledExactlyOnceWith(1, expect.objectContaining({ note: "Keep both" }));
});

it("leaves desktop clicks immediate", async () => {
  const { answer, keep, tap } = setup(false);
  await tap(keep);
  expect(answer).toHaveBeenCalledOnce();
});
