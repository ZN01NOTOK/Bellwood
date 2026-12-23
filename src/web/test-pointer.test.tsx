import { fireEvent, render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { expect, it } from "vitest";
import { pointerClick, withPointerClicks } from "./test-pointer.ts";

function watched() {
  const seen: [string, number, string][] = [];
  render(<button type="button">Go</button>);
  const button = screen.getByRole("button");
  for (const type of ["pointerdown", "click"] as const) button.addEventListener(type, (event) => {
    const { pointerId, pointerType } = event as PointerEvent;
    seen.push([type, pointerId, pointerType]);
  });
  return { button, seen };
}
const explicit = (button: Element) => {
  const pen = { pointerId: 2, pointerType: "pen" };
  fireEvent(button, new PointerEvent("pointerdown", { ...pen, bubbles: true }));
  fireEvent(button, new PointerEvent("pointerup", { ...pen, bubbles: true }));
  fireEvent(button, new PointerEvent("click", { pointerId: 0, pointerType: "mouse", detail: 1, bubbles: true }));
};
const EXPLICIT = [["pointerdown", 2, "pen"], ["click", 0, "mouse"]];

it("sends one click, from the pointer that was pressed", async () => {
  const { button, seen } = watched();
  await pointerClick(button);
  expect(seen).toEqual([["pointerdown", 1, "mouse"], ["click", 1, "mouse"]]);
});

it("leaves a click that names its pointer as written, during the input and after it", async () => {
  const { button, seen } = watched();
  await withPointerClicks(async () => explicit(button));
  explicit(button);
  expect(seen).toEqual([...EXPLICIT, ...EXPLICIT]);
});

it("changes nothing for the input after it", async () => {
  const { button, seen } = watched();
  await pointerClick(button);
  seen.length = 0;
  await userEvent.click(button);
  expect(seen).toEqual([["pointerdown", 1, "mouse"], ["click", 0, ""]]);
});
