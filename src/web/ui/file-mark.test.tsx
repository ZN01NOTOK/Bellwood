import { render } from "@testing-library/react";
import { expect, it } from "vitest";
import { UI_TARGET } from "../../shared/ui-target.ts";
import { contrastRatio } from "../lib/palette.ts";
import { TargetFileCard } from "./row.tsx";

it.each([
  ["Sketch.MD", "text/plain", "markdown"],
  ["notes.txt", "text/markdown", "text"],
  ["plan.v2.CsV", "application/vnd.ms-excel", "csv"],
  ["app.d.ts", "", "ts"],
  ["bundle.tar.GZ", "", "archive"],
  [".env.production.local", "", "settings"],
  ["package-lock.json", "application/json", "lock"],
  ["Dockerfile", "", "package"],
  ["report", "Application/PDF; version=1.7", "pdf"],
  ["recording", "video/quicktime", "Video"],
  ["constructor", "application/octet-stream", "FileText"],
  ["notes.md.unknown", "", "FileText"],
])("keeps %s as the button name and uses its format before MIME", (name, mime, icon) => {
  const { getByRole } = render(<TargetFileCard name={name} mime={mime} onOpen={() => {}} />);
  const mark = getByRole("button", { name }).querySelector("svg");
  expect(mark).toHaveAttribute("data-icon", icon);
  expect(mark).toHaveAttribute("aria-hidden", "true");
});

it.each(["pdf", "csv", "log", "md", "py", "mp4", "unknown"])("lets disabled ink reach every painted part of a %s mark", (ext) => {
  const name = `sample.${ext}`;
  const { container } = render(
    <>
      <TargetFileCard name={name} disabled />
      <TargetFileCard name={name} disabled onOpen={() => {}} />
      <TargetFileCard name={name} kind="attachment" onRemove={() => {}} />
    </>,
  );
  const cards = container.querySelectorAll(".t-file-main");
  expect(Array.from(cards, (card) => card.matches(":disabled, [data-disabled]"))).toEqual([true, true, false]);
  const icons = Array.from(cards, (card) => card.querySelector("svg")!);
  expect(new Set(icons.map((icon) => icon.outerHTML)).size).toBe(1);
  const paints = [icons[0]!, ...icons[0]!.querySelectorAll("*")]
    .flatMap((node) => ["fill", "stroke", "color"].map((attr) => node.getAttribute(attr)))
    .filter((paint) => paint && paint !== "none" && paint !== "currentColor");
  expect(paints.length > 0).toBe(ext !== "unknown");
  for (const paint of paints) expect(paint).toMatch(/^var\(--file-mark-ink, var\(--t-file-\w+\)\)$/);
});

it("distinguishes common formats even without color", () => {
  const formats = "md txt pdf docx xlsx pptx csv js ts jsx tsx py go rs java c cpp cs rb kt vue php swift json yml zip mp4 mp3 sqlite log fig svg ttf dmg".split(" ");
  const { container } = render(<>{formats.map((ext) => <TargetFileCard key={ext} name={`sample.${ext}`} />)}</>);
  const shapes = Array.from(container.querySelectorAll("svg"), (svg) =>
    Array.from(svg.querySelectorAll("path"), (path) => path.getAttribute("d")).join(" "));
  expect(new Set(shapes).size).toBe(formats.length);
});

it("keeps file marks readable on the card and during interaction", () => {
  for (const palette of Object.values(UI_TARGET.colors)) {
    for (const [token, color] of Object.entries(palette)) {
      if (!token.startsWith("file")) continue;
      for (const surface of [palette.raised, palette.hover, palette.press]) {
        expect(contrastRatio(color, surface), token).toBeGreaterThanOrEqual(3);
      }
    }
  }
});
