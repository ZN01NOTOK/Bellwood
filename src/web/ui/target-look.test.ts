import { render } from "@testing-library/react";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { describe, expect, it } from "vitest";
import { splitCssBlocksAndDeclarations } from "../../../test/css-guard.ts";
import { UI_PART_EXPORTS, UI_TARGET } from "../../shared/ui-target.ts";
import { UI_SCALE_ROOT_PX } from "../../shared/ui-tokens.ts";
import { contrastRatio as contrast } from "../lib/palette.ts";
import { Loader } from "./loader.tsx";
import { TargetSelect } from "./select.tsx";
import * as icons from "./target-icons.ts";

const CSS = readFileSync("src/web/ui/target.css", "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
/** The digest of the shapes in the approved icon files. A change here needs a new original. */
const APPROVED_ICONS = "c03a4981f27cd0229d29a10cde3d197d60cd588aacda40e6bc49a101f01e8818";
const kebab = (name: string) => name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
const rem = (value: number) => (value === 0 ? "0" : `${value}rem`);

function expected() {
  const { typeRem, rhythmRem, radiiPx, motionMs, colors, shadows, icon } = UI_TARGET;
  const shared = new Map<string, string>([
    ...Object.entries(typeRem).map(([name, type]): [string, string] => [`--t-type-${kebab(name)}`, `${type.weight} ${rem(type.size)}/${rem(type.line)} var(--font-${name === "code" ? "code" : "ui"})`]),
    ...Object.entries(rhythmRem).flatMap(([part, sizes]) => Object.entries(sizes).map(([name, value]): [string, string] => [`--t-${kebab(part)}-${kebab(name)}`, rem(value)])),
    ...Object.entries(radiiPx).map(([name, value]): [string, string] => [`--t-radius-${kebab(name)}`, `${value}px`]),
    ...Object.entries(motionMs).map(([name, value]): [string, string] => [`--t-motion-${kebab(name)}`, `${value}ms`]),
    ["--t-icon-small", rem(icon.smallRem)],
    ["--t-icon-thin", `${icon.thinPx}px`],
    ["--t-touch-action-space", `${UI_TARGET.touchActionSpacePx}px`],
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
    ...(css.match(/(?:^|[\s;{])(?:font-size|font-weight|line-height|opacity):(?!\s*(?:max\(16px|inherit\b))[^;]+/g) ?? []),
    ...(css.match(/border-radius:\s*(?!0;|var\(--t-radius-)[^;]+/g) ?? []).filter((value) => /\d/.test(value.replaceAll(/var\([^)]*\)|\b0\b/g, ""))),
  ].map((value) => value.trim());
}

describe("target look", () => {
  const [head, dark] = CSS.split('&[data-ui-theme="dark"] {');
  const rules = CSS.slice(CSS.indexOf("\n}\n") + 3);
  const blocks = splitCssBlocksAndDeclarations(CSS).blocks.flatMap((block) => (block.header.startsWith("@media") ? [...block.blocks] : [block]));
  const styles = (selector: string) => Object.fromEntries(blocks.filter((block) => block.header === selector)
    .flatMap((block) => block.declarations.map(({ prop, value }) => [prop, value])));

  it("switches desktop line button fills immediately and preserves the default tint", () => {
    expect(styles(".t-button").transition).toBe("background-color var(--t-motion-tint)");
    expect(styles(':root[data-start-shell="desktop"] .t-button[data-kind="line"]').transition).toBe("none");
  });

  it("draws the neutral line beside expanded steps", () => {
    expect(styles(".t-steps")["border-left"]).toBe("1.5px solid var(--t-hairline)");
  });

  it("fades only the top of conversations and both ends of the project list", () => {
    const top = "var(--more-top, 0) * var(--t-scroll-fade)";
    const bottom = "var(--more-bottom, 0) * var(--t-scroll-fade)";
    expect(styles('[data-scrolls="chat"]')["mask-image"]).toBe(`linear-gradient(transparent, black calc(${top}))`);
    expect(styles('[data-scrolls="projects"]')["mask-image"]).toBe(`linear-gradient(transparent, black calc(${top}), black calc(100% - ${bottom}), transparent)`);
    const all = [...blocks, ...blocks.flatMap((block) => block.blocks)];
    const masked = all.filter(({ declarations }) => declarations.some(({ prop, value }) => /^(-webkit-)?mask(-image)?$/.test(prop) && value !== "none"));
    // The name of a tab is cut there and does not scroll.
    expect(masked.map(({ header }) => header)).toEqual(['[data-scrolls="chat"]', '[data-scrolls="projects"]', ".t-tab-name"]);
  });

  it("scrolls behind both top corners while keeping the last line above the box", () => {
    const log = styles('[data-scrolls="chat"]');
    const radius = styles(".t-box")["border-radius"];
    expect(radius).toBe("var(--t-radius-message-box)");
    expect(styles(".t-box")["box-shadow"]).toContain("0 0 0 1px");
    expect(log["margin-bottom"]).toBe(`calc(0px - ${radius})`);
    expect(log["padding-bottom"]).toBe(radius);
    expect(log["scroll-padding-bottom"]).toBe(radius);
    expect(styles(".nc-input")["border-radius"]).toBe(radius);
    expect(styles('[data-area="chat"] :is(.t-box, .t-end-bar)').position).toBe("relative");
  });

  it("hands the wheel on from code and charts to the conversation around them", () => {
    expect(styles("[data-scrolls]")["overscroll-behavior"]).toBe("contain");
    expect(styles("[data-scrolls] [data-scrolls]")["overscroll-behavior"]).toBe("auto");
  });

  it("writes everything in the medium weight and only titles, words that stand out and counts in semibold", () => {
    const { typeRem } = UI_TARGET;
    const heavy = Object.entries(typeRem).filter(([, { weight }]) => weight !== 500);
    expect(Object.fromEntries(heavy.map(([name, { weight }]) => [name, weight]))).toEqual({ title: 600, textStrong: 600, messageStrong: 600, badge: 600 });
    const { title, message, text, note, smallTitle } = typeRem;
    expect([title, message, text, note, smallTitle].map(({ size }) => size * 16)).toEqual([15, 14, 13, 12, 11]);
  });

  it("gives desktop prose links a blue color and preserves underlines and keyboard focus", () => {
    expect(styles(".t-link")).toMatchObject({ color: "var(--t-ink)", "text-decoration": "underline" });
    expect(styles(':root[data-start-shell="desktop"] .t-link')).toEqual({ color: "var(--t-link)" });
    const focus = blocks.find(({ header }) => header.split(/,\s*/).includes(".t-link:focus-visible"));
    expect(styles(focus!.header).outline).toBe("2px solid var(--t-focus, var(--t-ink))");
    for (const { link } of Object.values(UI_TARGET.colors)) {
      const red = Number.parseInt(link.slice(1, 3), 16);
      const green = Number.parseInt(link.slice(3, 5), 16);
      const blue = Number.parseInt(link.slice(5), 16);
      expect(blue).toBeGreaterThan(green);
      expect(green).toBeGreaterThan(red);
    }
  });

  it("keeps selection and actions distinct and image controls readable", () => {
    const picture = { ...UI_TARGET.colors.dark, ...UI_TARGET.pictureColors };
    for (const c of [...Object.values(UI_TARGET.colors), picture]) {
      expect(contrast(c.onAction, c.buttonHover)).toBeGreaterThan(contrast(c.onAction, c.button));
      expect(contrast(c.body, c.softSelected)).toBeGreaterThan(1.2);
    }
    expect(contrast(picture.ink, picture.lightbox)).toBeGreaterThanOrEqual(7);
    expect(contrast(picture.ink, picture.hairline)).toBeGreaterThanOrEqual(7);
  });

  it("pairs secondary text with the surface that actually changes under it", () => {
    const desktop = ':root[data-start-shell="desktop"] ';
    const states = blocks.filter(({ header }) => /\.t-(row-main|menu-row|float-row|answer|set-main)\b/.test(header));
    for (const state of ["press", "selected"]) {
      const filled = states.filter(({ header }) => styles(header).background === `var(--t-${state})`);
      expect(filled.length).toBeGreaterThan(0);
      for (const { header } of filled) expect(styles(header)["--t-soft"], header).toBe(`var(--t-soft-${state})`);
    }
    expect(styles(desktop + ".t-group:has(> button.t-group-toggle:active)")["--t-soft"]).toBe("var(--t-soft-press)");
    const main = '.t-button[data-kind="main"]';
    expect(styles(desktop + main)).toMatchObject({ "--t-action": "var(--t-button)", "--t-action-hover": "var(--t-button-hover)" });
    expect(styles(main)).toMatchObject({ background: "var(--t-action)", color: "var(--t-on-action)" });
    expect(styles(main + ":hover:not(:active)").background).toBe("var(--t-action-hover)");
    expect(styles(main + ":active").background).toBe("color-mix(in srgb, var(--t-action-hover) 88%, black)");
    expect(styles(".t-badge")).toMatchObject({ background: "var(--t-needs-you)", color: "var(--t-on-needs-you)" });
    expect(styles(desktop + ".t-badge")["--t-needs-you"]).toBe("var(--t-badge)");
    expect(styles(desktop + ".t-lightbox-name").background).toBe("var(--t-lightbox)");
    expect(styles(desktop + ".t-input::placeholder").opacity).toBe("inherit");
    expect(styles(".t-input::placeholder").color).toBe("var(--t-soft)");
  });

  it("keeps disabled indicators distinct while values and historical text stay readable", () => {
    const desktop = ':root[data-start-shell="desktop"] ';
    const overrides = blocks.filter(({ header }) => header.startsWith(desktop) && styles(header)["--t-disabled"]);
    expect(overrides.map(({ header }) => header)).toEqual([desktop + ":is(.t-answer, .t-form-label, .t-input)"]);
    expect(styles(overrides[0]!.header)["--t-disabled"]).toBe("var(--t-soft)");
    expect(styles(".t-select:disabled").color).toBe("var(--t-disabled)");
    expect(styles(".t-file-main:is(:disabled, [data-disabled])")).toMatchObject({
      color: "var(--t-disabled)",
      "--file-mark-ink": "currentColor",
    });
    const labels = blocks.filter(({ header }) => header.startsWith(desktop) && styles(header).color === "var(--t-soft)");
    const { getByRole } = render(createElement(TargetSelect, { label: "Host computer", value: "Office", options: [], disabled: true, onValueChange: () => {} }));
    const trigger = getByRole("combobox");
    const selector = labels.map(({ header }) => header.replaceAll(desktop, "")).join(", ");
    expect(trigger.querySelector(selector)).toHaveTextContent("Office");
    expect(trigger.querySelector("svg")!.closest(selector)).toBeNull();
    for (const part of [".t-select", ".t-chip", ".t-file-main", ".t-row-name", ".t-row-end", ".t-set-name", ".t-set-value", ".t-menu-name", ".t-menu-end"]) {
      expect(labels.some(({ header }) => header.includes(part)), part).toBe(true);
    }
  });

  it("tells names, text and what explains them apart by color, and keeps all of them easy to read", () => {
    for (const [theme, colors] of Object.entries(UI_TARGET.colors)) {
      const { ink, body, soft, base, side, raised, own, hover, selected } = colors;
      const dark = theme === "dark";
      expect([ink, body, soft]).toEqual(dark ? ["#efefef", "#e4e4e4", "#c2c2c2"] : ["#171717", "#282828", "#505050"]);
      for (const under of [base, raised, own]) {
        expect(contrast(body, under)).toBeGreaterThan(7);
        expect(contrast(ink, under)).toBeGreaterThan(contrast(body, under) * (dark ? 1.1 : 1.2));
        expect(contrast(body, under)).toBeGreaterThan(contrast(soft, under) * 1.2);
      }
      for (const under of [base, side, raised, own, hover, selected]) expect(contrast(soft, under)).toBeGreaterThan(4.5);
    }
    const colorOf = (part: string) => styles(part).color;
    for (const part of [".t-prose", ".t-own", ".t-box .t-input", ".t-code-body", ".t-code-page", ".t-csv"]) expect(colorOf(part), part).toBe("var(--t-body)");
    for (const part of [".t-row", ".t-panel-press", ".t-prose :is(h1, h2, h3, h4, h5, h6)", ".t-link", ".t-question", ".t-check-row[aria-current]"]) expect(colorOf(part), part).toBe("var(--t-ink)");
    for (const part of [".t-row-end", ".t-prose blockquote", ".t-table th", ".t-check-row", "div.t-row-main,\n.t-row[data-over] .t-row-main"]) expect(colorOf(part), part).toBe("var(--t-soft)");
  });

  it("gives each part the text of its role", () => {
    const font = (selector: string) => styles(selector).font;
    const roles = {
      title: [".t-panel-title", ".t-panel-press", ".t-form-title"],
      "text-strong": [".t-row[data-needs-you] .t-row-name", ".t-float-heading"],
      text: [".t-row", ".t-group", ".t-set", ".t-button", ".t-file", ".t-menu-row", ".t-model", ".t-select", ".t-strip", ".t-input"],
      note: [".t-row-end", ".t-group-end", ".t-group[data-small]", ".t-answer-end"],
      "small-title": [".t-meters"],
      message: [".t-prose", ".t-own", ".t-quiet", ".t-question", ".t-answer", ".t-box .t-input"],
      "message-strong": [".t-check-row[aria-current]", ".t-prose strong", ".t-prose :is(h1, h2, h3, h4, h5, h6)"],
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

  it("changes only colors in a reply, its Copy and your own message with the pointer", () => {
    const pointed = blocks.filter(({ header }) => /\.t-(?:message|reply|own|quiet)[^,]*:hover/.test(header)).flatMap(({ declarations }) => declarations.map(({ prop }) => prop));
    expect(new Set(pointed)).toEqual(new Set(["color"]));
    expect(styles(".t-message-foot").height).toBe("var(--t-icon-button-size)");
  });

  it("draws Copy under a reply 12px large, with room for the press, and its line right under the start of the text", () => {
    const { icon, rhythmRem: { iconButton } } = UI_TARGET;
    // The two sheets of Copy go from 1.75 to 14.25 on the grid of 16.
    const px = icon.smallRem * 16;
    expect(px * (12.5 / 16) + icon.thinPx).toBeCloseTo(12, 1);
    expect(iconButton.row * UI_SCALE_ROOT_PX.sm).toBeGreaterThanOrEqual(24);
    const start = (iconButton.row * 16 - px) / 2 + px * (1.75 / 16) - icon.thinPx / 2;
    expect(styles(".t-message-foot > .t-icon-button:first-child")["margin-left"]).toBe("-0.5rem");
    expect(start - 0.5 * 16).toBeCloseTo(0, 1);
  });

  it("draws the loader as an open ring with the line of the icons at every size", () => {
    for (const props of [{}, { late: true }, { size: "page" as const }]) {
      const svg = render(createElement(Loader, props)).container.querySelector("svg")!;
      expect(svg).toHaveAttribute("stroke-width", "1.5");
      expect(svg).toHaveAttribute("stroke-linecap", "round");
      expect(svg).toHaveAttribute("stroke", "currentColor");
      expect([...svg.children].map((shape) => [shape.tagName, shape.getAttribute("d"), shape.getAttribute("vector-effect")])).toEqual([["path", "M8 2.5A5.5 5.5 0 1 1 2.5 8", "non-scaling-stroke"]]);
    }
    expect(blocks.filter(({ header }) => header.includes("t-loader")).flatMap(({ declarations }) => declarations.map(({ prop }) => prop)).filter((prop) => prop.startsWith("stroke"))).toEqual([]);
    expect(styles(".t-loader")).toMatchObject({ width: "1rem", height: "1rem" });
    expect(styles('.t-loader[data-size="page"]')).toEqual({ width: "1.25rem", height: "1.25rem" });
  });

  it("draws the loader soft in a page and at the end of a settings row, and in the color around it elsewhere", () => {
    for (const part of [".t-loader-page", ".t-set-value", ".t-set-end > .t-set-busy"]) expect(styles(part).color, part).toBe("var(--t-soft)");
    expect(blocks.filter(({ header, declarations }) => header.includes("t-loader") && declarations.some(({ prop }) => prop === "color")).map(({ header }) => header)).toEqual([".t-loader-page"]);
  });

  it("turns only the arc around the viewBox center, keeping delayed visibility on the stationary loader", () => {
    const late = "t-late var(--t-motion-tint) var(--t-motion-wait) backwards";
    const turn = "t-loading var(--t-motion-loading) linear infinite";
    const arcs = ".t-loader > path, .loading-ring > path";
    const animations = (list: typeof blocks) => Object.fromEntries(list.filter(({ header }) => header.includes("t-loader") || header.includes("loading-ring"))
      .flatMap(({ header, declarations }) => declarations.filter(({ prop }) => prop.startsWith("animation")).map(({ value }) => [header, value])));
    const top = splitCssBlocksAndDeclarations(CSS).blocks;
    const media = (header: string) => top.filter((block) => block.header === header).flatMap((block) => [...block.blocks]);
    expect(UI_TARGET.motionMs.loading).toBe(1000);
    expect(animations(top.filter(({ header }) => !header.startsWith("@")))).toEqual({ ".t-loader-page, .t-loader[data-late]": late });
    expect(animations(media("@media (prefers-reduced-motion: no-preference)"))).toEqual({ [arcs]: turn });
    expect(styles(arcs)["transform-origin"]).toBe("center");
    expect(animations(media("@media (prefers-reduced-motion: reduce)"))).toEqual({});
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
    light.delete("--t-ease-settle");
    expect(Object.fromEntries(light)).toEqual(Object.fromEntries(want.light));
    expect(Object.fromEntries(declared(dark!.slice(0, dark!.indexOf("}"))))).toEqual(Object.fromEntries(want.dark));
    const picture = CSS.split('& .t-window[data-width="image"] {')[1]!;
    expect(Object.fromEntries(declared(picture.slice(0, picture.indexOf("}"))))).toEqual(Object.fromEntries(Object.entries(UI_TARGET.pictureColors).map(([name, value]) => [`--t-${kebab(name)}`, value])));
  });

  it("puts what lies on top of a column one step above it, and every fill in dark above what it lies on", () => {
    const { base, side, raised, own, hover, selected, selectedRow, press, hairline, rim, edge } = UI_TARGET.colors.dark;
    const rising = (...colors: string[]) => expect(colors).toEqual([...new Set(colors)].sort());
    rising(base, side, raised, hover, selected, press, rim, edge);
    rising(raised, own, selected);
    rising(raised, hairline, rim);
    expect(selectedRow).toBe(selected);
    for (const part of [".t-box", ".t-end-bar", ".t-float", ".t-toast", ".t-window", ".t-chart", ".t-question[data-card]", ".t-question-failed[data-card]"]) {
      expect(styles(part).background, part).toBe("var(--t-raised)");
    }
    expect(styles(".t-pane-handle").background).toBe("var(--t-side-edge)");
    expect(styles(".t-pane-handle[data-line]").background).toBe("var(--t-hairline)");
  });

  it("shows no line beside the left column in light, where the colors alone part the columns", () => {
    const { base, sideEdge, raised } = UI_TARGET.colors.light;
    expect([sideEdge, raised]).toEqual([base, base]);
  });

  it("writes no color, text size, weight or corner outside the variables", () => {
    expect(strayValues(".a { color: #fff; font-size: 13px; border-radius: 6px; background: rgb(0 0 0); opacity: 0.5; }")).toHaveLength(5);
    expect(strayValues(rules)).toEqual([]);
  });

  it("uses only variables that exist", () => {
    const known = new Set(declared(CSS).keys());
    expect([...rules.matchAll(/var\((--t-[\w-]+)/g)].map((match) => match[1]!).filter((name) => !known.has(name))).toEqual([]);
  });

  it.each(["Pin", "PinFilled"] as const)("matches the desktop project original for %s", (name) => {
    const source = readFileSync(`test/fixtures/project-icons/${name}.svg`, "utf8");
    const original = new DOMParser().parseFromString(source, "image/svg+xml").documentElement;
    const drawn = render(createElement(icons[name])).container.querySelector("svg")!;
    for (const attr of original.attributes) {
      if (attr.name !== "xmlns") expect(drawn.getAttribute(attr.name)).toBe(attr.value);
    }
    expect(drawn.childElementCount).toBe(original.childElementCount);
    for (const [index, path] of [...original.children].entries()) expect(path.isEqualNode(drawn.children[index]!)).toBe(true);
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
