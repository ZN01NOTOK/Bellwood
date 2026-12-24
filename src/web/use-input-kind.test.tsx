import { fireEvent, render, renderHook, screen } from "@testing-library/react";
import { expect, it } from "vitest";
import { useInputKind } from "./use-input-kind.ts";

it("shows the ring for the keyboard only, and not for typing", () => {
  render(<><button>Open</button><input aria-label="Name" /></>);
  const { unmount } = renderHook(() => useInputKind());
  const kind = () => document.documentElement.dataset.input;
  const button = screen.getByRole("button");
  const field = screen.getByRole("textbox");
  expect(kind()).toBe("pointer");
  fireEvent.keyDown(field, { key: "a" });
  fireEvent.keyDown(field, { key: "ArrowLeft" });
  fireEvent.keyDown(button, { key: "Tab", altKey: true });
  expect(kind()).toBe("pointer");
  fireEvent.keyDown(field, { key: "Tab" });
  expect(kind()).toBeUndefined();
  fireEvent.pointerDown(button);
  expect(kind()).toBe("pointer");
  fireEvent.keyDown(button, { key: "ArrowDown" });
  expect(kind()).toBeUndefined();
  unmount();
  expect(kind()).toBeUndefined();
});
