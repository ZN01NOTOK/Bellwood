import { render } from "@testing-library/react";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { describe, expect, it } from "vitest";
import { splitCssBlocksAndDeclarations } from "../../../test/css-guard.ts";
import { UI_PART_EXPORTS, UI_TARGET } from "../../shared/ui-target.ts";
import * as icons from "./target-icons.ts";

const CSS = readFileSync("src/web/ui/target.css", "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
/** The digest of the shapes in the approved icon files. A change here needs a new original. */
const APPROVED_ICONS = "9b3e979a0862885fa371efff4a53db7f7ba3cd7351520d34bf34dd44f3da4c70";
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
  const blocks = splitCssBlocksAndDeclarations(CSS).blocks.flatMap((block) => (block.header.startsWith("@media") ? [...block.blocks] : [block]));
  const styles = (selector: string) => Object.fromEntries(blocks.filter((block) => block.header === selector)
    .flatMap((block) => block.declarations.map(({ prop, value }) => [prop, value])));

  it("draws the neutral line beside expanded steps", () => {
    expect(styles(".t-steps")["border-left"]).toBe("1.5px solid var(--t-hairline)");
  });

  it("hands the wheel on from code and charts to the conversation around them", () => {
    expect(styles("[data-scrolls]")["overscroll-behavior"]).toBe("contain");
    expect(styles("[data-scrolls] [data-scrolls]")["overscroll-behavior"]).toBe("auto");
  });

  it("tells roles apart by weights that the Chinese font has, and keeps what stands beside a name close to its size", () => {
    const { typeRem } = UI_TARGET;
    expect([...new Set(Object.values(typeRem).map(({ weight }) => weight as number))].sort((a, b) => a - b)).toEqual([400, 500, 600]);
    const { title, name, nameStrong, text, note, smallTitle, message, messageNow, messageStrong } = typeRem;
    for (const steps of [[text, name, nameStrong], [note, name, title], [message, messageNow, messageStrong]]) expect(steps.map(({ weight }) => weight)).toEqual([400, 500, 600]);
    const size = ({ size }: { size: number }) => size * 16;
    expect([title, message, name, text, note, smallTitle].map(size)).toEqual([15, 14, 13, 13, 12, 11]);
    expect(size(name) - size(note)).toBeLessThanOrEqual(1);
  });

  it("gives each part the text of its role", () => {
    const font = (selector: string) => styles(selector).font;
    const roles = {
      title: [".t-panel-title", ".t-panel-press", ".t-form-title"],
      name: [".t-row", ".t-group", ".t-set", ".t-button", ".t-file"],
      "name-strong": [".t-row[data-needs-you] .t-row-name", ".t-float-heading"],
      text: [".t-menu-row", ".t-model", ".t-select", ".t-set-value", ".t-strip", ".t-input", "div.t-row-main,\n.t-row[data-over] .t-row-main"],
      note: [".t-row-end", ".t-group-end", ".t-answer-end"],
      "small-title": [".t-group[data-small]", ".t-meters"],
      message: [".t-prose", ".t-own", ".t-quiet", ".t-question", ".t-answer", ".t-box .t-input"],
      "message-now": [".t-check-row[aria-current]"],
      "message-strong": [".t-prose strong", ".t-prose :is(h1, h2, h3, h4, h5, h6)"],
    };
    for (const [role, parts] of Object.entries(roles)) for (const part of parts) expect(font(part), part).toBe(`var(--t-type-${role})`);
  });

  it("writes a group title in ink over rows with marks, and in gray where the names under it would look the same", () => {
    expect([".t-group", ".t-group[data-small]", '.t-panel[data-place="settings"] .t-group'].map((part) => styles(part).color)).toEqual(["var(--t-ink)", "var(--t-soft)", "var(--t-soft)"]);
  });

  it("only brightens a line of words under the pointer and keeps the ring for the keyboard", () => {
    for (const state of ["button.t-quiet:hover", "button.t-quiet:active"]) expect(styles(state)).toEqual({ color: "var(--t-ink)" });
    expect(blocks.filter(({ header }) => header.includes(".t-quiet:focus-visible")).flatMap(({ declarations }) => declarations.map(({ prop }) => prop))).toContain("outline");
  });

  it("changes nothing about the size of a message or its Copy with the pointer", () => {
    const pointed = blocks.filter(({ header }) => /\.t-(?:message|own|quiet)[^,]*:hover/.test(header)).flatMap(({ declarations }) => declarations.map(({ prop }) => prop));
    expect(new Set(pointed)).toEqual(new Set(["color"]));
    expect(styles(":is(.t-message-actions, .t-message-foot)").height).toBe("var(--t-icon-button-size)");
  });

  it("keeps the loader of a settings row ink where its value is muted", () => {
    expect(styles(".t-set-value").color).toBe("var(--t-soft)");
    expect(styles(".t-set-value > .t-loader").color).toBe("var(--t-ink)");
  });

  it("wraps code at spaces, scrolls unbreakable runs and keeps commands on one line", () => {
    expect(styles(".t-code-body")).toMatchObject({ "white-space": "pre-wrap" });
    expect(styles(".t-code[data-line] > .t-code-body")).toMatchObject({ "white-space": "pre" });
  });

  it("gives a page of code no card and scrolls its long lines with the page", () => {
    const page = styles(".t-code-page");
    expect(page).toMatchObject({ flex: "1", font: "var(--t-type-code)" });
    expect(Object.keys(page).filter((prop) => /^(?:border|box-shadow|background)/.test(prop))).toEqual([]);
    expect(styles(".t-code-page > pre")).toMatchObject({ width: "max-content", "min-width": "100%", "white-space": "pre" });
  });

  it("cuts a long title short in its button and keeps the name where a plain title has it", () => {
    expect(styles(".t-cut")).toMatchObject({ "min-width": "0", overflow: "hidden", "text-overflow": "ellipsis", "white-space": "nowrap" });
    expect(styles(".t-panel-press")).toMatchObject({ "min-width": "0", "margin-left": "calc(-1 * var(--t-row-pad-x))", padding: "0 var(--t-row-pad-x)", font: styles(".t-panel-title").font });
    expect(styles(".t-panel-head[data-back] .t-panel-press")).toEqual({ "margin-left": "-0.25rem", "padding-left": "0.25rem" });
  });

  it("keeps the fill of a menu row inside its window, around one center, and apart from the next one", () => {
    const { radiiPx, rhythmRem } = UI_TARGET;
    expect(radiiPx.menu).toBe(radiiPx.menuRow + rhythmRem.menu.pad * 16);
    expect(styles(".t-menu > [data-scrolls]").padding).toBe("var(--t-menu-pad)");
    expect(styles(".t-menu > [data-scrolls],\n.t-menu-list").gap).toBe("var(--t-row-between)");
    expect(styles(".t-row")).toMatchObject({ "min-height": "var(--t-row-height)", "padding-block": "calc(var(--t-row-between) / 2)" });
  });

  it("fills nothing under text that is pressed on its own", () => {
    const all = [...blocks, ...blocks.flatMap((block) => block.blocks)];
    const pressed = all.filter(({ header }) => /\.t-(?:panel-press|select)(?![\w-])/.test(header));
    expect(pressed.some(({ header }) => header.includes(":hover"))).toBe(true);
    expect(pressed.filter(({ declarations }) => declarations.some(({ prop }) => prop.startsWith("background")))).toEqual([]);
  });

  it("tells the selected row of the dark left column from the one under the pointer", () => {
    expect(UI_TARGET.colors.dark.selectedRow).not.toBe(UI_TARGET.colors.dark.hover);
  });

  it("keeps target.css and UI_TARGET in step, both ways", () => {
    const want = expected();
    const light = declared(head!);
    light.delete("--t-ease-working");
    light.delete("--t-ease-loading");
    light.delete("--t-ease-settle");
    expect(Object.fromEntries(light)).toEqual(Object.fromEntries(want.light));
    expect(Object.fromEntries(declared(dark!.slice(0, dark!.indexOf("}"))))).toEqual(Object.fromEntries(want.dark));
  });

  it("writes no color, text size, weight or corner outside the variables", () => {
    expect(strayValues(".a { color: #fff; font-size: 13px; border-radius: 6px; background: rgb(0 0 0); opacity: 0.5; }")).toHaveLength(5);
    expect(strayValues(rules)).toEqual([]);
  });

  it("uses only variables that exist", () => {
    const known = new Set(declared(CSS).keys());
    expect([...rules.matchAll(/var\((--t-[\w-]+)/g)].map((match) => match[1]!).filter((name) => !known.has(name))).toEqual([]);
  });

  it("draws every icon with the approved paths, under its registered name", async () => {
    expect(Object.keys(icons).sort()).toEqual([...UI_PART_EXPORTS.icon.target!].sort());
    const shapes = (svg: Element) => [...svg.children].map((shape) => [shape.tagName, ...["d", "cx", "cy", "r", "x", "y", "width", "height", "rx", "fill"].map((name) => {
      const value = shape.getAttribute(name);
      return name === "d" || value === null ? value : Number.isNaN(Number(value)) ? value : Number(value);
    })]);
    const drawn = Object.entries(icons).sort(([a], [b]) => (a < b ? -1 : 1)).map(([name, TargetIcon]) => {
      const svg = render(createElement(TargetIcon, { strokeWidth: 2 })).container.querySelector("svg")!;
      expect(svg.getAttribute("stroke-width"), name).toBe("1.5");
      expect(svg, name).toHaveAttribute("aria-hidden", "true");
      return [name, shapes(svg)];
    });
    expect(createHash("sha256").update(JSON.stringify(drawn)).digest("hex")).toBe(APPROVED_ICONS);
  });
});
