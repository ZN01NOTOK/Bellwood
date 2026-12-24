import { render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type * as React from "react";
import { expect, it, vi } from "vitest";
import type { QuotaVendor } from "../../../selectors.ts";
import { SETTLE_MS } from "../../../limits.ts";
import { pointerClick } from "../../../test-pointer.ts";
import { Usage } from "./Usage.tsx";

const at = (date: Date) => date.getTime() / 1000;
const today = new Date();
today.setHours(23, 59, 0, 0);
const claude: QuotaVendor = {
  id: "claude", name: "Claude", exhausted: false,
  windows: [
    { key: "five_hour", short: "5h", percent: 1, resetsAt: at(today), warning: false },
    { key: "seven_day", short: "7d", percent: 96, resetsAt: at(new Date(2031, 11, 29, 3, 0)), warning: true },
  ],
};
const gemini: QuotaVendor = { id: "gemini", name: "Antigravity", group: "Gemini", exhausted: false, windows: [{ key: "five_hour", short: "5h", percent: 0, resetsAt: null, warning: false }] };

function show(props: Partial<React.ComponentProps<typeof Usage>>) {
  const onRetry = vi.fn();
  const view = (next: typeof props) => <Usage blocks={[]} statuses={[]} loading={false} readFailed={false} onRetry={onRetry} {...next} />;
  const { rerender } = render(view(props));
  return { onRetry, update: (next: typeof props) => rerender(view(next)) };
}
const again = () => screen.getByRole("button", { name: "Try again" });

it("says the time today, the day after that, and the whole of both under the pointer", () => {
  show({ blocks: [claude, gemini] });
  const rows = within(screen.getByRole("region", { name: "Claude" })).getAllByRole("listitem");
  expect(rows[0]).toHaveTextContent("5 hoursResets 23:591%");
  expect(rows[1]).toHaveTextContent("7 daysResets Dec 2996%");
  expect(rows[1]).toHaveAttribute("title", "7 days, resets December 29, 2031 at 03:00");
  expect(screen.getByRole("progressbar", { name: "Used in 7 days, resets December 29, 2031 at 03:00" })).toHaveAttribute("aria-valuenow", "96");
  expect(within(screen.getByRole("region", { name: "Antigravity Gemini" })).getByRole("listitem")).toHaveTextContent("5 hours0%");
});

it("keeps the order of the vendors while the first reading of one is on its way", () => {
  const statuses = [{ name: "Codex", phase: "loading" }, { name: "Claude", phase: "fresh" }] as const;
  show({ blocks: [claude], statuses, loading: true });
  expect(screen.getAllByRole("region").map((group) => group.getAttribute("aria-label"))).toEqual(["Codex", "Claude"]);
  expect(screen.getAllByRole("img", { name: "Loading" })).toHaveLength(1);
});

it("names what it could not update, and keeps the line while it asks again", async () => {
  const failed = { blocks: [claude], statuses: [{ name: "Claude", phase: "fresh" }, { name: "Codex", phase: "failed" }, { name: "Antigravity", phase: "failed" }] as const };
  const { onRetry, update } = show(failed);
  expect(screen.getByRole("alert")).toHaveTextContent("Couldn’t update Codex and Antigravity");
  await new Promise((done) => setTimeout(done, SETTLE_MS + 20));
  await pointerClick(again());
  expect(onRetry).toHaveBeenCalledTimes(1);
  update({ blocks: [claude], statuses: [{ name: "Claude", phase: "loading" }, { name: "Codex", phase: "loading" }], loading: true });
  expect(screen.getByRole("alert")).toHaveTextContent("Couldn’t update Codex and Antigravity");
  expect(again()).toHaveAttribute("aria-busy", "true");
  update({ blocks: [claude], statuses: [{ name: "Claude", phase: "fresh" }] });
  expect(screen.queryByRole("alert")).toBeNull();
});

it("says so in the center when there is nothing to show", async () => {
  const { onRetry, update } = show({ loading: true });
  expect(screen.getByRole("img", { name: "Loading" })).toHaveAttribute("data-size", "page");
  update({ readFailed: true });
  expect(screen.getByRole("alert")).toHaveTextContent("Couldn’t update usage");
  await userEvent.click(again());
  expect(onRetry).toHaveBeenCalledTimes(1);
  update({ readFailed: true, loading: true });
  await waitFor(() => expect(again()).toHaveAttribute("aria-busy", "true"));
  update({});
  expect(screen.getByRole("status")).toHaveTextContent("No usage available");
});
