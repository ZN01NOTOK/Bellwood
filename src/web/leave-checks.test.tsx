import { render } from "@testing-library/react";
import { Activity } from "react";
import { expect, it } from "vitest";
import { holdsLeaving, useLeaveCheck } from "./leave-checks.ts";

function Form({ isDirty }: { isDirty: boolean }) {
  useLeaveCheck("unsaved", isDirty);
  return null;
}

it("counts a form while it is mounted, also when it is hidden, and not after that", () => {
  const show = (mode: "visible" | "hidden", isDirty: boolean | null) => <Activity mode={mode}>{isDirty !== null && <Form isDirty={isDirty} />}</Activity>;
  const { rerender, unmount } = render(show("visible", false));
  const after = (mode: "visible" | "hidden", isDirty: boolean | null) => {
    rerender(show(mode, isDirty));
    return holdsLeaving("unsaved");
  };
  expect(holdsLeaving("unsaved")).toBe(false);
  expect([after("visible", true), after("hidden", true), after("hidden", null)]).toEqual([true, true, false]);
  expect([after("hidden", true), after("visible", true), after("visible", null)]).toEqual([true, true, false]);
  expect(after("hidden", true)).toBe(true);
  unmount();
  expect(holdsLeaving("unsaved")).toBe(false);
});
