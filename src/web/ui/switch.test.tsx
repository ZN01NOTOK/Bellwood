import { readFileSync } from "node:fs";
import { render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { UI_TARGET } from "../../shared/ui-target.ts";
import { contrastRatio } from "../lib/palette.ts";
import { Switch, TargetSwitch } from "./switch.tsx";

it.each(["light", "dark"] as const)("keeps the checked pending switch at 3:1 in %s and blocks repeated input", async theme => {
  const change = vi.fn();
  const { rerender } = render(<TargetSwitch checked busy onCheckedChange={change} />);
  const control = screen.getByRole("switch");
  expect(control).toHaveAttribute("aria-busy", "true");
  expect(control).toHaveAttribute("aria-disabled", "true");
  expect(control).toBeChecked();
  expect(control).toHaveClass("t-switch");
  expect(control.firstElementChild).toHaveClass("t-switch-thumb");
  const css = readFileSync("src/web/ui/target.css", "utf8");
  expect(css).toContain('.t-switch[aria-checked="true"] { background: var(--t-action); }');
  expect(css).toMatch(/\.t-switch-thumb \{[^}]*background: var\(--t-on-action\)/);
  const { action, onAction } = UI_TARGET.colors[theme];
  expect(contrastRatio(action, onAction)).toBeGreaterThanOrEqual(3);
  const user = userEvent.setup();
  await user.click(control);
  await user.keyboard(" ");
  expect(change).not.toHaveBeenCalled();
  rerender(<TargetSwitch checked onCheckedChange={change} />);
  await user.keyboard(" ");
  expect(change).toHaveBeenCalledExactlyOnceWith(false);
});

it("keeps the disabled pending phone switch free of desktop glyphs", async () => {
  const change = vi.fn();
  render(<Switch variant="settings" checked disabled aria-busy="true" onCheckedChange={change} />);
  const control = screen.getByRole("switch");
  expect(control).toBeDisabled();
  expect(control.querySelector("svg")).toBeNull();
  await userEvent.click(control);
  expect(change).not.toHaveBeenCalled();
});
