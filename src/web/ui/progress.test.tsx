import { render, screen, within } from "@testing-library/react";
import { expect, it } from "vitest";
import { MeterGroup, MeterList, MeterRow, TargetProgress } from "./progress.tsx";

it.each([[41, "41", "41%"], [0, "0", "0%"], [100, "100", "100%"], [140, "100", "100%"], [-3, "0", "0%"]])("draws %s as long as it says", (value, now, width) => {
  render(<TargetProgress value={value} label="Used" />);
  const bar = screen.getByRole("progressbar", { name: "Used" });
  expect(bar).toHaveAttribute("aria-valuenow", now);
  expect(bar).toHaveAttribute("aria-valuemin", "0");
  expect(bar).toHaveAttribute("aria-valuemax", "100");
  expect(bar.firstElementChild).toHaveStyle({ width });
});

it("names a group and keeps its rows while they are read again", () => {
  render(<MeterList><MeterGroup name="Codex" busy><MeterRow name="5 hours" note="Resets 15:05" value={92} label="Used in 5 hours, resets 15:05" title="The whole date" /></MeterGroup></MeterList>);
  const group = screen.getByRole("region", { name: "Codex" });
  expect(within(group).getByRole("heading", { name: /Codex/ })).toBeInTheDocument();
  expect(within(group).getByRole("img", { name: "Loading" })).toBeInTheDocument();
  expect(within(group).getByRole("listitem")).toHaveAttribute("title", "The whole date");
  expect(within(group).getByRole("listitem")).toHaveTextContent("5 hoursResets 15:0592%");
});
