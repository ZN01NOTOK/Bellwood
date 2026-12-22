import { render } from "@testing-library/react";
import { readdirSync, readFileSync } from "node:fs";
import { createElement } from "react";
import { describe, expect, it } from "vitest";
import { UI_TARGET } from "../../shared/ui-target.ts";
import * as icons from "./target-icons.ts";

const CSS = readFileSync("src/web/ui/target.css", "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const ICON_DIR = "design/ui-target/icons";
const kebab = (name: string) => name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
const rem = (value: number) => (value === 0 ? "0" : `${value}rem`);

function expected() {
  const { typeRem, rhythmRem, radiiPx, motionMs, colors, shadows } = UI_TARGET;
  const shared = new Map<string, string>([
    ...Object.entries(typeRem).map(([name, type]): [string, string] => [`--t-type-${kebab(name)}`, `${type.weight} ${rem(type.size)}/${rem(type.line)} var(--font-${name === "code" ? "code" : "ui"})`]),
    ...Object.entries(rhythmRem).flatMap(([part, sizes]) => Object.entries(sizes).map(([name, value]): [string, string] => [`--t-${kebab(part)}-${kebab(name)}`, rem(value)])),
    ...Object.entries(radiiPx).map(([name, value]): [string, string] => [`--t-radius-${kebab(name)}`, `${value}px`]),
    ...Object.entries(motionMs).map(([name, value]): [string, string] => [`--t-motion-${kebab(name)}`, `${value}ms`]),
  ]);
  const themed = (theme: "light" | "dark") => new Map<string, string>([
    ...Object.entries(colors[theme]).map(([name, value]): [string, string] => [`--t-${kebab(name)}`, value]),
    ...Object.entries(shadows[theme]).map(([name, value]): [string, string] => [`--t-shadow-${kebab(name)}`, value]),
  ]);
  return { light: new Map([...shared, ...themed("light")]), dark: themed("dark") };
}

function declared(css: string): Map<string, string> {
  return new Map([...css.matchAll(/(--t-[\w-]+):\s*([^;]+);/g)].map((match) => [match[1]!, match[2]!.trim()]));
}

/** What a rule writes by hand although UI_TARGET has a name for it. */
function strayValues(css: string): string[] {
  return [
    ...(css.match(/#[0-9a-f]{3,8}\b/gi) ?? []),
    ...(css.match(/\b(?:rgb|hsl|oklch)a?\(/gi) ?? []),
    ...(css.match(/(?:^|[\s;{])(?:font-size|font-weight|line-height|opacity):(?!\s*max\(16px)[^;]+/g) ?? []),
    ...(css.match(/border-radius:\s*(?!0;|var\(--t-radius-)[^;]+/g) ?? []).filter((value) => /\d/.test(value.replaceAll(/var\([^)]*\)|\b0\b/g, ""))),
  ].map((value) => value.trim());
}

describe("target look", () => {
  const [head, dark] = CSS.split('&[data-ui-theme="dark"] {');
  const rules = CSS.slice(CSS.indexOf("\n}\n") + 3);

  it("keeps target.css and UI_TARGET in step, both ways", () => {
    const want = expected();
    const light = declared(head!);
    light.delete("--t-ease-working");
    light.delete("--t-ease-loading");
    expect(Object.fromEntries(light)).toEqual(Object.fromEntries(want.light));
    expect(Object.fromEntries(declared(dark!.slice(0, dark!.indexOf("}"))))).toEqual(Object.fromEntries(want.dark));
  });

  it("writes no color, text size, weight or corner outside the variables", () => {
    expect(strayValues(".a { color: #fff; font-size: 13px; border-radius: 6px; background: rgb(0 0 0); opacity: 0.5; }")).toHaveLength(5);
    expect(strayValues(rules)).toEqual([]);
  });

  it("uses only variables that exist", () => {
    const known = new Set([...declared(CSS).keys(), "--t-dot-rest"]);
    expect([...rules.matchAll(/var\((--t-[\w-]+)/g)].map((match) => match[1]!).filter((name) => !known.has(name))).toEqual([]);
  });

  it("draws every icon with the paths of its original, under the same name", () => {
    const names = readdirSync(ICON_DIR).filter((file) => file.endsWith(".svg")).map((file) => file.slice(0, -4)).sort();
    expect(Object.keys(icons).sort()).toEqual(names);
    const shapes = (svg: Element) => [...svg.children].map((shape) => [shape.tagName, ...["d", "cx", "cy", "r", "x", "y", "width", "height", "rx", "fill"].map((name) => {
      const value = shape.getAttribute(name);
      return name === "d" || value === null ? value : Number.isNaN(Number(value)) ? value : Number(value);
    })]);
    for (const [name, TargetIcon] of Object.entries(icons)) {
      const original = new DOMParser().parseFromString(readFileSync(`${ICON_DIR}/${name}.svg`, "utf8"), "image/svg+xml").documentElement;
      const drawn = render(createElement(TargetIcon, { strokeWidth: 2 })).container.querySelector("svg")!;
      expect(shapes(drawn), name).toEqual(shapes(original));
      expect(drawn.getAttribute("stroke-width"), name).toBe("1.5");
      expect(drawn, name).toHaveAttribute("aria-hidden", "true");
    }
  });
});
