import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { serverInfoFor, type ResolveRouterItemResponse } from "../shared/index.ts";
import { createClient, type HubClient } from "./client.ts";
import { AskCard } from "./components/AskCard.tsx";
import { DeviceScope } from "./device-scope.tsx";
import { SETTLE_MS } from "./limits.ts";
import { answeredItem } from "./test-utils.ts";
import { Question } from "./ui/question.tsx";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function setup() {
  vi.useFakeTimers();
  const answer = vi.fn<HubClient["postAnswerAsk"]>(async (id, body) => answeredItem({ askMessageId: id }, body).body as ResolveRouterItemResponse);
  const client = { ...createClient(null), postAnswerAsk: answer };
  const card = { question: "Which copies?", options: ["Keep both copies", "Delete one", "Delete both copies"], answered: false };
  render(<DeviceScope client={client} server={serverInfoFor("darwin")}><AskCard card={card} messageId={1} conversationId={1} files={[]} deliverables={[]} canAnswer /></DeviceScope>);
  const keep = screen.getByRole("button", { name: /Keep both/ });
  const second = screen.getByRole("button", { name: /Delete one/ });
  const remove = screen.getByRole("button", { name: /Delete both/ });
  const frame = keep.closest("[data-ask-card]")!;
  const move = (top: number) => {
    vi.spyOn(frame, "getBoundingClientRect").mockReturnValue(new DOMRect(12, top, 366, 335));
    for (const [index, button] of [keep, second, remove].entries()) {
      vi.spyOn(button, "getBoundingClientRect").mockReturnValue(new DOMRect(16, top + 123 + index * 48, 358, 44));
    }
  };
  move(464);
  const advance = (ms: number) => vi.advanceTimersByTime(ms);
  const tap = async (button: HTMLElement, hold = 0) => {
    fireEvent.pointerDown(button);
    advance(hold);
    fireEvent.pointerUp(button);
    await act(async () => { fireEvent.click(button, { detail: 1 }); });
  };
  return { answer, keep, second, remove, move, advance, tap };
}

it("blocks the old Keep coordinate when wrapping moves Delete over it without moving the card origin", async () => {
  const { answer, keep, second, advance, tap } = setup();
  advance(800);
  const y = keep.getBoundingClientRect().top + 32;
  vi.spyOn(keep, "getBoundingClientRect").mockReturnValue(new DOMRect(16, 562, 488, 44));
  vi.spyOn(second, "getBoundingClientRect").mockReturnValue(new DOMRect(16, 610, 488, 44));
  expect(y).toBeGreaterThan(second.getBoundingClientRect().top);
  expect(y).toBeLessThan(second.getBoundingClientRect().bottom);
  advance(180);
  await tap(second, 700);
  expect(answer).not.toHaveBeenCalled();
  await tap(keep);
  expect(answer).toHaveBeenCalledExactlyOnceWith(1, expect.objectContaining({ choice: "Keep both copies" }));
});

it("guards a growing option even when its own top and left stay fixed", async () => {
  const { answer, keep, advance, tap } = setup();
  advance(800);
  vi.spyOn(keep, "getBoundingClientRect").mockReturnValue(new DOMRect(16, 587, 358, 68));
  await tap(keep);
  expect(answer).not.toHaveBeenCalled();
  advance(500);
  await tap(keep);
  expect(answer).toHaveBeenCalledOnce();
});

it("guards a shifted note submit button without delaying a stationary option", async () => {
  const { answer, keep, advance, tap } = setup();
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "Keep both" } });
  const send = screen.getByRole("button", { name: "Send" });
  advance(800);
  vi.spyOn(send, "getBoundingClientRect").mockReturnValue(new DOMRect(338, 755, 32, 32));
  await tap(send);
  expect(answer).not.toHaveBeenCalled();
  await tap(keep);
  expect(answer).toHaveBeenCalledExactlyOnceWith(1, expect.objectContaining({ choice: "Keep both copies", note: "Keep both" }));
});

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

it("accepts a desktop mouse click immediately after the same settled question moves", () => {
  vi.useFakeTimers();
  const answer = vi.fn();
  render(<Question id="1" text="Which copies?" answers={["Keep both copies", "Delete one"]} onAnswer={answer} />);
  const keep = screen.getByRole("button", { name: /Keep both/ });
  const rect = vi.spyOn(keep, "getBoundingClientRect").mockReturnValue(new DOMRect(16, 587, 358, 44));
  vi.advanceTimersByTime(SETTLE_MS);
  rect.mockReturnValue(new DOMRect(16, 200, 358, 44));
  fireEvent.scroll(window);
  const mouse = { button: 0, pointerId: 1, pointerType: "mouse", isPrimary: true };
  fireEvent.pointerDown(keep, mouse);
  fireEvent.pointerUp(keep, mouse);
  fireEvent(keep, new PointerEvent("click", { ...mouse, detail: 1, bubbles: true }));
  expect(answer).toHaveBeenCalledExactlyOnceWith("Keep both copies");
});
