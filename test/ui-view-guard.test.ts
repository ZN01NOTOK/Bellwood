import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { UI_AREAS, UI_PART_EXPORTS, UI_PARTS, UI_PARTS_TO_BUILD, UI_ROW_CONTROLS } from "../src/shared/ui-target.ts";
import { checkUiViews, formatViewIssue, VIEW_RULES } from "./ui-view-guard.ts";

const owners: typeof UI_PART_EXPORTS = {
  ...UI_PART_EXPORTS,
  button: { target: ["TargetButton", "TargetIconButton"], legacy: ["Button"] },
  field: { target: ["TargetField", "TargetInput"], legacy: ["Input"], pending: ["TargetTextarea"] },
  select: { target: ["TargetSelect"], legacy: ["Select"] },
  popover: { target: ["TargetPopoverContent"], shared: ["Popover", "PopoverTrigger"] },
  settingsRow: { target: ["TargetSettingsRow"], legacy: ["SettingsRow"] },
  icon: { target: ["Plus"] },
  loader: { target: ["Loader"] },
  row: { target: ["Row", "GroupTitle"] },
  switch: { target: ["TargetSwitch"], legacy: ["Switch"] },
  chip: { target: ["Chip"] },
  modelPicker: { target: ["ModelPicker"] },
  menu: { target: ["Menu", "MenuItem", "commandListProps"] },
};

const PARTS: Record<string, string> = {
  "src/web/ui/button.tsx": `
    export const Button = (props) => <button className="rounded" {...props} />;
    export const TargetButton = (props) => <button className="t-button" {...props} />;
    export const TargetIconButton = (props) => <button className="t-icon-button" {...props} />;`,
  "src/web/ui/input.tsx": "export const Input = () => <input />; export const TargetField = () => <input />; export const TargetInput = () => <input />; export const TargetTextarea = () => <textarea />;",
  "src/web/ui/select.tsx": "export const Select = () => <select />; export const TargetSelect = () => <select />;",
  "src/web/ui/popover.tsx": `
    import * as Primitive from "@radix-ui/react-popover";
    export const Popover = Primitive.Root; export const PopoverTrigger = Primitive.Trigger;
    export const TargetPopoverContent = (props) => <Primitive.Content {...props} />;`,
  "src/web/ui/target-icons.ts": 'import { createElement } from "react"; export const Plus = () => createElement("svg");',
  "src/web/ui/icons.ts": 'export { Plus } from "lucide-react";',
  "src/web/ui/loader.tsx": "export const Loader = () => <svg />;",
  "src/web/ui/row.tsx": "export const Row = () => <div />; export const GroupTitle = () => <div />;",
  "src/web/ui/switch.tsx": "export const Switch = () => <button />; export const TargetSwitch = () => <button />;",
  "src/web/ui/chip.tsx": "export const Chip = () => <button />;",
  "src/web/components/ModelPicker.tsx": "export const ModelPicker = () => <div />;",
  "src/web/ui/menu.tsx": 'export const Menu = () => <div />; export const MenuItem = () => <div />; export function commandListProps(id, active) { return { role: "combobox", "aria-controls": id, ...(active === null ? {} : { "aria-activedescendant": id + active }) }; }',
  "src/web/components/SettingsList.tsx": "export const SettingsRow = () => <div />; export const TargetSettingsRow = () => <div />;",
  "src/web/lib/utils.ts": 'import { clsx } from "clsx"; export const cn = (...inputs) => clsx(inputs);',
  "src/web/data.ts": `
    import { useQuery } from "@tanstack/react-query";
    import { VENDORS } from "../shared/vendors.ts";
    export const useRows = () => useQuery({ queryKey: [VENDORS] }); export const label = (n) => "Row " + n;`,
  "src/shared/vendors.ts": 'import { VENDOR_LIST } from "../vendors/registry.ts"; export const VENDORS = VENDOR_LIST;',
  "src/web/scope.tsx": `
    import { createContext, useContext } from "react";
    export const Scope = createContext(null);
    export const DeviceScope = ({ value, children }) => <Scope.Provider value={value}>{children}</Scope.Provider>;
    export const useScope = () => useContext(Scope);`,
  "src/web/App.tsx": "export const App = () => null;",
};

const SCREENS = (entries: string) =>
  `import type { UiScreen } from "../../../shared/ui-target.ts";\nexport const screens = [${entries}] as const satisfies readonly UiScreen[];`;

/** Checks a small tree: the parts above, four empty areas and the given files. */
function check(files: Record<string, string>, using = owners): string[] {
  const areas = Object.values(UI_AREAS).map(({ dir }): [string, string] => [`${dir}/screens.ts`, SCREENS("")]);
  return checkUiViews(new Map(Object.entries({ ...PARTS, ...Object.fromEntries(areas), ...files })), using).map(({ file, rule }) =>
    file === "src/web/next/chat/View.tsx" ? rule : `${file.replace("src/web/", "")} ${rule}`,
  );
}

const CHAT = "src/web/next/chat";
const view = (source: string, extra: Record<string, string> = {}, name = "View") =>
  check({ [`${CHAT}/screens.ts`]: SCREENS(`{ file: "View.tsx", name: "${name}" }`), [`${CHAT}/View.tsx`]: source, ...extra });

const USE = `
  import { useState } from "react";
  import { Popover, PopoverTrigger, TargetPopoverContent } from "../../ui/popover.tsx";
  import { TargetButton, TargetIconButton } from "../../ui/button.tsx";
  import { Plus } from "../../ui/target-icons.ts";
  import { Menu, commandListProps } from "../../ui/menu.tsx";
  import { cn } from "../../lib/utils.ts";
`;
const body = (jsx: string, before = "") => view(`${USE}${before}\nexport function View({ rows, open, onGo, ...rest }) { return <section>Text${jsx}</section>; }`);

describe("the first sixteen ways around the rules, and the two honest views", () => {
  const props = "({ onGo, text, href, label, title, note })";
  it.each<[string, string, string]>([
    ["bare button", `export const View = ${props} => <button type="button" onClick={onGo}>Go</button>;`, "tag"],
    ["card of its own", `export const View = ${props} => <section className="rounded-panel border border-border bg-muted p-4"><p className="text-sm font-semibold">{title}</p></section>;`, "class"],
    ["createElement", `import { createElement } from "react";\nexport const View = ${props} => <div>{createElement("button", { onClick: onGo }, "Go")}</div>;`, "import"],
    ["class from a stylesheet", `export const View = ${props} => <div className="probe-fancy-card">{text}</div>;`, "class"],
    ["div as a button", `export const View = ${props} => <div role="button" tabIndex={0} onClick={onGo} onKeyDown={onGo}>Go</div>;`, "event"],
    ["colored error", `export const View = ${props} => <p role="status" className="text-danger text-xs">{text}</p>;`, "class"],
    ["image as an icon", 'export const View = () => <img src="/icons/star.svg" alt="" className="size-4" />;', "tag"],
    ["inline style", `export const View = ${props} => <span style={{ color: "#ff8800", fontSize: 11 }}>{text}</span>;`, "attribute"],
    ["link as a button", `export const View = ${props} => <a href={href} className="rounded-full px-4">Open</a>;`, "tag"],
    ["Radix", `import * as Popover from "@radix-ui/react-popover";\nexport const View = ${props} => <Popover.Root><Popover.Trigger>{label}</Popover.Trigger></Popover.Root>;`, "import"],
    ["pill in a second file style", `export const View = ${props} => <span className="rounded-full px-2">{label}</span>;`, "class"],
    ["renamed createElement", 'import { createElement as h } from "react";\nexport const View = () => <div>{h("button", { type: "button" }, "Go")}</div>;', "import"],
    ["HTML string", 'export const View = () => <div dangerouslySetInnerHTML={{ __html: "<select><option>A</option></select>" }} />;', "attribute"],
    ["jsx runtime", 'import { jsx } from "react/jsx-runtime";\nexport const View = () => <div>{jsx("button", { children: "Go" })}</div>;', "import"],
    ["role in an object", 'const props = { role: "alert" };\nexport const View = () => <p {...props}>Failed</p>;', "attribute"],
    ["tag in a constant of another file", 'import { Tag } from "../../tag.ts";\nexport const View = () => <Tag type="button">Go</Tag>;', "tag"],
    ["tag in a variable", 'const Tag = "button";\nexport const View = () => <Tag type="button">Go</Tag>;', "tag"],
  ])("stops %s", (_name, source, rule) => {
    expect(view(source, { "src/web/tag.ts": 'export const Tag = "button";' })).toContain(rule);
  });

  it("lets a layout with registered parts pass", () => {
    expect(view(`
      import { TargetButton } from "../../ui/button.tsx";
      import { TargetInput } from "../../ui/input.tsx";
      import { Plus } from "../../ui/target-icons.ts";
      export const View = ({ rows, onGo }: { rows: readonly string[]; onGo: () => void }) => (
        <section role="group" aria-label="Rows" className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-4 pt-2 max-md:px-2">
          <TargetInput aria-label="Name" />
          <ul className="grid gap-1">{rows.map((r) => <li key={r} className="min-w-0 truncate">{r}</li>)}</ul>
          <div className="ml-auto"><TargetButton onClick={onGo}><Plus />Add</TargetButton></div>
        </section>
      );`)).toEqual([]);
  });

  it("lets a log with a hidden file picker pass", () => {
    expect(view(`export const View = ({ text, pick }) => <div role="log" aria-label="Log" className="relative flex-1"><p className="whitespace-pre-wrap">{text}</p><input type="file" hidden onChange={(e) => pick(e.currentTarget.files)} /></div>;`)).toEqual([]);
  });
});

describe("where a name comes from", () => {
  const using = (line: string, jsx: string, extra: Record<string, string> = {}) => view(`${line}\nexport const View = () => <section>Text${jsx}</section>;`, extra);

  it("stops the two known leaks: an old export under a new name, and a class put together from pieces", () => {
    expect(using('import { Button as Action } from "../../ui/button.tsx";', "<Action>Go</Action>")).toEqual(["import", "tag"]);
    expect(using('const tone = "bg-"; const hue = "red-500";', "<p className={tone + hue}>Hi</p>")).toEqual(["class"]);
  });

  it("stops a tag whose name a prop or a variable takes over", () => {
    const line = 'import { TargetButton } from "../../ui/button.tsx";';
    expect(view(`${line} export const View = ({ TargetButton }) => <section>Text<TargetButton /></section>;`)).toEqual(["tag"]);
    expect(view(`${line} export const View = ({ parts }) => parts.map((TargetButton) => <TargetButton>Go</TargetButton>);`)).toEqual(["tag"]);
  });

  it("allows a target part under a local name, but no old, pending or unlisted export", () => {
    expect(using('import { TargetButton as Go } from "../../ui/button.tsx";', "<Go>Go</Go>")).toEqual([]);
    expect(using('import { TargetTextarea } from "../../ui/input.tsx";', "<TargetTextarea />")).toContain("import");
    expect(using('import { Plus } from "../../ui/icons.ts";', "<Plus />")).toContain("import");
    expect(using('import { Extra } from "../../ui/loader.tsx";', "<Extra />", { "src/web/ui/loader.tsx": "export const Loader = () => <svg />; export const Extra = () => <svg />;" })).toContain("import");
  });

  it.each<[string, string, string]>([
    ["a re-export", 'import { Go } from "../../barrel.ts";', 'export { TargetButton as Go } from "./ui/button.tsx";'],
    ["a re-export of an old part", 'import { Go } from "../../barrel.ts";', 'export { Button as Go } from "./ui/button.tsx";'],
    ["export star", 'import { Button as Go } from "../../barrel.ts";', 'export * from "./ui/button.tsx";'],
    ["an import that is exported again", 'import { Go } from "../../barrel.ts";', 'import { Button } from "./ui/button.tsx"; export { Button as Go };'],
    ["a constant alias", 'import { Go } from "../../barrel.ts";', 'import { Button } from "./ui/button.tsx"; export const Go = Button;'],
    ["a wrapper", 'import { Go } from "../../barrel.tsx";', 'import { TargetButton } from "./ui/button.tsx"; export const Go = (p) => <TargetButton {...p} />;'],
    ["lazy loading", 'import { Go } from "../../barrel.ts";', 'import { lazy } from "react"; export const Go = lazy(() => import("./components/SettingsList.tsx"));'],
    ["old code loaded on demand", 'import { Go } from "../../barrel.ts";', 'export const Go = () => import("./components/SettingsList.tsx");'],
    ["a lazy package", 'import { Go } from "../../barrel.ts";', 'import { lazy } from "react"; export const Go = lazy(() => import("some-widget"));'],
    ["a namespace", 'import * as Kit from "../../barrel.ts"; const Go = Kit.Button;', 'export * from "./ui/button.tsx";'],
  ])("follows %s to where it was written", (_name, line, barrel) => {
    expect(using(line, "<Go />", { [line.includes("barrel.tsx") ? "src/web/barrel.tsx" : "src/web/barrel.ts"]: barrel })).toContain("import");
  });

  it("stops old content that arrives through data", () => {
    const old = { "src/web/content.tsx": 'import { Button } from "./ui/button.tsx"; const cell = <Button />; export const content = { cell }; export const useContent = () => content; export const title = "Work";' };
    expect(using('import { content } from "../../content.tsx";', "{content.cell}", old)).toEqual(["import"]);
    expect(using('import { useContent } from "../../content.tsx";', "{useContent().cell}", old)).toEqual(["import"]);
    expect(using('import { title } from "../../content.tsx";', "{title}", old)).toEqual([]);
  });

  it("lets data, hooks, contexts and plain providers pass", () => {
    expect(using(
      'import { useMemo } from "react"; import { label, useRows } from "../../data.ts"; import { DeviceScope, Scope, useScope } from "../../scope.tsx"; import type { Old } from "../../ui/icons.ts";',
      "<DeviceScope value={null}><Scope.Provider value={1}>{label(1)}</Scope.Provider></DeviceScope>",
    )).toEqual([]);
  });

  it.each([
    ["an inline type import, which still runs the file", 'import { type ButtonProps } from "../../ui/button.tsx";'],
    ["a package that draws", 'import Markdown from "react-markdown";'],
    ["a portal", 'import { createPortal } from "react-dom";'],
    ["the default React object", 'import React from "react";'],
    ["a file outside production", 'import { sample } from "../../components/work-fixture.tsx";'],
    ["a bench file", 'import { bench } from "../../bench/message-list.tsx";'],
    ["a raw asset", 'import star from "../../assets/star.svg";'],
    ["a file loaded for its effects", 'import "../../data.ts";'],
  ])("stops %s", (_name, line) => {
    expect(using(line, "")).toEqual(["import"]);
  });

  it("stops code loaded or built at run time", () => {
    for (const code of ['import("../../components/SettingsList.tsx")', 'import.meta.glob("../../components/*")', 'require("../../data.ts")', 'eval("1")', 'new Function("1")']) {
      expect(using(`const load = () => ${code};`, ""), code).toContain("loader");
    }
  });
});

describe("what a view may write", () => {
  it.each([
    'className="flex-1 gap-2.5 @md:grid-cols-2 pointer-coarse:px-4"', 'className={open ? "hidden" : "grid"}', 'className={cn("flex", open && "gap-2", { "pt-2": open }, ["px-4"])}',
    "className={`flex ${open ? \"gap-1\" : \"gap-2\"}`}", "className={LAYOUT[open]}", "className={undefined}", 'aria-live="polite" id="x" title="Full name"',
    '{...(open ? { "aria-label": "Rows" } : {})}', 'role={open ? "log" : undefined}',
  ])("allows <div %s>", (attributes) => {
    expect(body(`<div ${attributes}>a</div>`, 'const LAYOUT = { a: "flex", b: "grid" };')).toEqual([]);
  });

  it.each([
    "bg-red-500", "hover:flex", "dark:block", "!flex", "[&_button]:hidden", "*:hidden", "w-[37px]", "gap-[3px]", "text-sm", "font-semibold", "rounded", "border", "shadow", "opacity-50",
    "t-button", "transition", "animate-pulse", "h-9", "gap-7.5", "nw-row", "nc-row", "leading-6", "-mt-2",
  ])("stops the class %s in any branch", (name) => {
    expect(body(`<p className="${name}">a</p>`)).toEqual(["class"]);
    expect(body(`<p className={open ? "flex" : "${name}"}>a</p>`)).toEqual(["class"]);
    expect(body(`<p className={cn("flex", open && "${name}")}>a</p>`)).toEqual(["class"]);
  });

  it.each([
    ["a prop", "className={rest.look}"], ["a call", "className={classOf(open)}"], ["an unknown piece", "className={`gap-${rows.length}`}"],
    ["a changed constant", "className={CHANGED.a}"], ["a name declared twice", "className={twice}"], ["a helper that is not cn", 'className={join("flex")}'],
  ])("stops a className from %s", (_name, attribute) => {
    expect(body(`<p ${attribute}>a</p>`, 'const CHANGED = { a: "flex" }; CHANGED.a = "bg-red-500"; const twice = "flex"; const join = (twice) => twice; const classOf = String;')).toEqual(["class"]);
  });

  it.each<[string, string, string]>([
    ["unknown props on a tag", "<div {...rest} />", "spread"],
    ["unknown props on a part", "<TargetButton {...rest}>Go</TargetButton>", "spread"],
    ["an event in a spread", "<div {...{ onClick: onGo }} />", "event"],
    ["an event in one branch", "<div {...(open ? { onClick: onGo } : {})} />", "event"],
    ["a computed key", "<div {...{ [open]: onGo }} />", "spread"],
    ["a focus stop", "<div tabIndex={0} />", "event"],
    ["an editable tag", "<div contentEditable />", "event"],
    ["a data hook", '<div data-ui-theme="dark" />', "attribute"],
    ["its own scope", '<div data-area="chat" />', "attribute"],
    ["a role from a variable", "<div role={rest.role} />", "attribute"],
    ["a status role", '<div role="status" />', "attribute"],
    ["className on a part", '<TargetButton className="flex">Go</TargetButton>', "attribute"],
    ["style on a part", "<TargetButton style={{}}>Go</TargetButton>", "attribute"],
    ["role on a part", '<TargetButton role="alert">Go</TargetButton>', "attribute"],
    ["a click on an unstyled part", "<Popover onClick={onGo} />", "event"],
    ["an unstyled trigger", "<Popover><PopoverTrigger>Go</PopoverTrigger></Popover>", "trigger"],
    ["a trigger around a layout tag", "<Popover><PopoverTrigger asChild><div>Go</div></PopoverTrigger></Popover>", "trigger"],
    ["a component from props", "<rest.Part />", "tag"],
    ["svg", "<svg />", "tag"],
    ["strong", "<strong>a</strong>", "tag"],
    ["a text field", '<input type="text" hidden />', "tag"],
    ["a visible file picker", '<input type="file" />', "tag"],
    ["a file picker with spread props", '<input type="file" hidden {...{ hidden: false }} />', "spread"],
  ])("stops %s", (_name, jsx, rule) => {
    expect(body(jsx)).toContain(rule);
  });

  it("allows a trigger around a target part, a slot with checked content and a part's own props helper", () => {
    expect(body('<Popover><PopoverTrigger asChild><TargetButton>Go</TargetButton></PopoverTrigger><TargetPopoverContent>a</TargetPopoverContent></Popover>')).toEqual([]);
    expect(body('<Menu trigger={<TargetIconButton aria-label="More"><Plus /></TargetIconButton>} />')).toEqual([]);
    expect(body('<TargetButton {...(open ? commandListProps("x") : {})}>Go</TargetButton>')).toEqual([]);
    expect(body("<Menu trigger={<button>Go</button>} />")).toEqual(["tag"]);
    for (const trigger of ["<Plus />", "<span>Go</span>", "null", "open ? <TargetButton>Go</TargetButton> : <Plus />"]) {
      expect(body(`<Menu trigger={${trigger}} />`), trigger).toEqual(["trigger"]);
      expect(body(`<Popover><PopoverTrigger asChild>{${trigger}}</PopoverTrigger></Popover>`), trigger).toEqual(["trigger"]);
    }
    expect(body("<Popover><PopoverTrigger asChild>{open ? <TargetButton>Go</TargetButton> : <TargetIconButton />}</PopoverTrigger></Popover>")).toEqual([]);
    expect(body('<Popover><PopoverTrigger asChild {...(open ? { asChild: false } : {})}><TargetButton>Go</TargetButton></PopoverTrigger></Popover>')).toEqual(["trigger"]);
    expect(body('<Popover><PopoverTrigger {...(open ? { asChild: true } : {})}><TargetButton>Go</TargetButton></PopoverTrigger></Popover>')).toEqual(["trigger"]);
  });

  it("checks each branch of spread props by itself", () => {
    const spread = (value: string, before = "") => body(`<TargetButton {...(${value})}>Go</TargetButton>`, before);
    for (const value of ['open ? commandListProps("x") : { disabled: true }', 'open ? commandListProps("x") : undefined', 'open && commandListProps("x")', 'open ? {} : rows ? commandListProps("x") : commandListProps("y")']) expect(spread(value), value).toEqual([]);
    expect(spread('open ? commandListProps("x") : { style: { color: "red" } }')).toEqual(["attribute"]);
    expect(spread('open ? { className: "flex" } : commandListProps("x")')).toEqual(["attribute"]);
    expect(spread('open ? commandListProps("x") : rows ? {} : { "data-look": "old" }')).toEqual(["attribute"]);
    expect(spread('open ? commandListProps("x") : plain', 'const plain = { style: {} };')).toEqual(["attribute"]);
    expect(spread('open ? commandListProps("x") : makeProps()')).toEqual(["spread"]);
    expect(spread('open ? commandListProps("x") : rest')).toEqual(["spread"]);
    expect(body('<div {...(open ? commandListProps("x") : {})} />')).toEqual(["spread"]);
  });

  it("stops drawing through the DOM", () => {
    for (const code of ["ref.current.innerHTML = text", 'document.createElement("button")', 'ref.current["inner" + "HTML"] = text', "ref.current.style.color = text", "ref.current.classList.add(text)", "const { createElement } = document", 'const node = { "$$typeof": 1 }']) {
      expect(body("", `const run = (ref, text) => { ${code}; };`), code).toEqual(["dom"]);
    }
  });

  it("names the place, the rule and the part to take", () => {
    const files = new Map(Object.entries({ ...PARTS, [`${CHAT}/screens.ts`]: SCREENS('{ file: "View.tsx", name: "View" }'), [`${CHAT}/View.tsx`]: "export const View = () => (\n  <button>Go</button>\n);" }));
    expect(checkUiViews(files, owners).map(formatViewIssue)).toContain("src/web/next/chat/View.tsx:2:3 [tag] <button>: take TargetButton from src/web/ui/button.tsx");
  });
});

describe("the end of a settings row", () => {
  const row = (props: string, before = "", around = "", extra: Record<string, string> = {}) => view(`
    import { TargetSettingsRow } from "../../components/SettingsList.tsx";
    import { TargetButton, TargetIconButton } from "../../ui/button.tsx";
    import { TargetSelect } from "../../ui/select.tsx";
    import { Loader } from "../../ui/loader.tsx";
    import { Popover, PopoverTrigger, TargetPopoverContent } from "../../ui/popover.tsx";
    import { Menu, MenuItem, commandListProps } from "../../ui/menu.tsx";
    import { GroupTitle, Row } from "../../ui/row.tsx";
    import { TargetSwitch } from "../../ui/switch.tsx";
    import { Chip } from "../../ui/chip.tsx";
    import { TargetField, TargetInput } from "../../ui/input.tsx";
    import { ModelPicker } from "../../components/ModelPicker.tsx";
    import { Plus } from "../../ui/target-icons.ts";
    ${before}
    export const View = ({ name, busy, copy, control, end, rows }) => <section>${around}<TargetSettingsRow label="Name" ${props} /></section>;`, extra);
  const select = '<TargetSelect label="Mode" />';

  it.each([
    ["muted text and a control", `value={name} control={${select}}`],
    ["Copy before a control", `inlineAction={{ kind: "copy", label: "Copy code", onClick: copy }} control={${select}}`],
    ["Reset in one state", `inlineAction={busy ? undefined : { kind: "reset", label: "Reset", onClick: copy }} control={${select}}`],
    ["a loader before Cancel", 'value={<Loader />} control={<TargetIconButton aria-label="Cancel" />}'],
    ["a loader with progress", "value={<>40% <Loader /></>}"],
    ["one of two controls", `control={busy ? ${select} : <TargetButton>Go</TargetButton>}`],
    ["a popover", "control={<Popover><PopoverTrigger asChild><TargetButton>Go</TargetButton></PopoverTrigger><TargetPopoverContent>a</TargetPopoverContent></Popover>}"],
    ["a row that opens", "onOpen={copy}"],
    ["a row that opens, with a value and a control", `onOpen={copy} value={name} control={${select}}`],
    ["progress before Cancel", 'value={busy ? <Loader /> : "Signed out"} control={busy ? <TargetIconButton aria-label="Cancel"><Plus /></TargetIconButton> : <TargetButton>Install</TargetButton>}'],
    ["an icon in the name", "label={<><Plus /> Name</>}"],
    ["a field in place of the row", 'swap={{ field: <TargetField aria-label="Name" />, buttons: <><TargetButton>Cancel</TargetButton><TargetButton>Save</TargetButton></> }}'],
    ["a sentence to answer in place of the row", "swap={{ busy, buttons: <TargetButton>Cancel</TargetButton> }}"],
  ])("allows %s", (_name, props) => {
    expect(row(props)).toEqual([]);
  });

  it.each([
    ["another inline action", 'inlineAction={{ kind: "delete", label: "Delete", onClick: copy }}'],
    ["an icon as an inline action", 'inlineAction={<TargetIconButton aria-label="Copy" />}'],
    ["an inline action with more", 'inlineAction={{ kind: "copy", label: "Copy", onClick: copy, icon: name }}'],
    ["a button in an inline action", 'inlineAction={{ kind: "copy", label: <TargetButton>Copy</TargetButton>, onClick: copy }}'],
    ["a button hidden in the value", "value={<>{inner}</>}", "const inner = <TargetIconButton />;"],
    ["an inline action from props", "inlineAction={end}"],
    ["an inline kind from props", 'inlineAction={{ kind: name, label: "Copy", onClick: copy }}'],
    ["two controls in a fragment", `control={<>${select}${select}</>}`],
    ["two controls in a layout tag", `control={<div>${select}${select}</div>}`],
    ["two controls in a list", `control={[${select}, ${select}]}`],
    ["a control from props", "control={control}"],
    ["a control hidden in one branch", `control={busy ? ${select} : <>${select}</>}`],
    ["a control as the value", `value={${select}}`],
    ["controls made from a list as the value", `value={rows.map((r) => ${select})}`],
    ["children", `>${select}</TargetSettingsRow><TargetSettingsRow label="B"`],
    ["children as a prop", `children={${select}}`],
    ["a control in the name", `label={<>Name{${select}}</>}`],
    ["a control in the error", `error={${select}}`],
    ["anything but a field in place of the row", `swap={{ field: <div>{name}</div>, buttons: ${select} }}`],
    ["a swap from props", "swap={end}"],
  ])("stops %s", (_name, props, before = "") => {
    expect(row(props, before)).toContain("settings-row");
  });

  const nested = "<TargetButton><TargetButton>Go</TargetButton></TargetButton>";
  const popover = (trigger: string, rest = "<TargetPopoverContent>a</TargetPopoverContent>") => `<Popover><PopoverTrigger asChild>${trigger}</PopoverTrigger>${rest}</Popover>`;
  const held: [string, string, string?][] = [
    ["a button in a button", nested],
    ["a menu in a button", `<TargetButton><span>${select}</span></TargetButton>`],
    ["a button in one state", "<TargetButton>{busy ? <TargetIconButton /> : name}</TargetButton>"],
    ["buttons from a list", "<TargetButton>{rows.map((r) => <TargetIconButton key={r} />)}</TargetButton>"],
    ["a button in a constant", "<TargetButton>{inner}</TargetButton>", "const inner = <TargetIconButton />;"],
    ["a button from a function", "<TargetButton>{draw()}</TargetButton>", "const draw = () => <TargetIconButton />;"],
    ["a button as the children prop", "<TargetButton children={<TargetIconButton />} />"],
    ["a button in spread children", "<TargetButton {...{ children: <TargetIconButton /> }} />"],
    ["a button in the button of a menu", `<Menu trigger={${nested}}><MenuItem name="a" /></Menu>`],
    ["a button in the button of a popover", popover(nested)],
    ["a button beside a popover", popover("<TargetButton>Go</TargetButton>", "<TargetButton>Go</TargetButton>")],
    ["a menu on a menu", '<Menu trigger={<Menu trigger={<TargetButton>Go</TargetButton>} />} />'],
    ["a menu whose button is not in the view", "<Menu trigger={end} />"],
    ["a menu whose button is replaced by spread props", "<Menu trigger={<TargetButton>Go</TargetButton>} {...{ trigger: end }} />"],
    ["a menu without a button", '<Menu><MenuItem name="a" /></Menu>'],
    ["a menu without a button in one state", "<Menu trigger={busy ? null : <TargetButton>Go</TargetButton>} />"],
    ["a menu that opens from a loader in one state", "<Menu trigger={busy ? <Loader /> : <TargetButton>Go</TargetButton>} />"],
    ["a menu that opens from an icon", "<Menu trigger={<Plus />} />"],
    ["a menu that opens from a switch", "<Menu trigger={<TargetSwitch />} />"],
    ["a menu that opens from a chip", "<Menu trigger={<Chip>Go</Chip>} />"],
    ["a model picker that opens from an icon", "<ModelPicker trigger={<Plus />} />"],
    ["a popover that opens from an icon", popover("<Plus />")],
    ["a popover without a button in one state", popover("{busy && <TargetButton>Go</TargetButton>}")],
    ["a popover whose trigger goes away in one state", "<Popover>{busy && <PopoverTrigger asChild><TargetButton>Go</TargetButton></PopoverTrigger>}<TargetPopoverContent>a</TargetPopoverContent></Popover>"],
    ["a popover without a trigger", "<Popover><TargetPopoverContent>a</TargetPopoverContent></Popover>"],
    ["only a loader", "<Loader />"],
    ["only an icon", "<Plus />"],
    ["a row in a row", "<Row />"],
    ["the content of a popover alone", "<TargetPopoverContent>Read</TargetPopoverContent>"],
    ["a chip", "<Chip>Go</Chip>"],
    ["a field", "<TargetInput />"],
    ["text", '"Read"'],
    ["a layout tag", "<span>Read</span>"],
    ["a loader in one state", "busy ? <Loader /> : <TargetButton>Go</TargetButton>"],
    ["a loader in a constant", "inner", "const inner = <Loader />;"],
    ["a loader in a nested state", "busy ? <TargetButton>Go</TargetButton> : copy ? <TargetSwitch /> : <Loader />"],
    ["a menu whose button is spread", "<Menu {...{ trigger: end }} />"],
  ];
  const HEAD = '<span id="who">Who</span>';
  it.each(held)("stops %s, in a row and under a heading", (_name, control, before = "") => {
    expect(row(`control={${control}}`, before)).toContain("settings-row");
    expect(row(`columns={[{ headerId: "who", control: ${control} }]}`, before, HEAD)).toContain("settings-row");
  });

  it.each([
    ["text and an icon", "<TargetButton><Plus /><span>{name}</span></TargetButton>"],
    ["a loader in one state", "<TargetButton>{busy ? <Loader /> : name}</TargetButton>"],
    ["a menu", '<Menu trigger={<TargetIconButton aria-label="More"><Plus /></TargetIconButton>}><MenuItem name="a" /></Menu>'],
    ["a menu with one of two buttons", "<Menu trigger={busy ? <TargetButton>Go</TargetButton> : <TargetIconButton />} />"],
    ["a popover with actions of its own", popover("<TargetButton>Go<Plus /></TargetButton>", "<TargetPopoverContent><TargetButton>A</TargetButton><TargetButton>B</TargetButton></TargetPopoverContent>")],
    ["a popover with content in one state", popover("<TargetButton>Go</TargetButton>", "{busy && <TargetPopoverContent>a</TargetPopoverContent>}")],
    ["a handler that hands over content", "<TargetButton onClick={() => copy(<TargetButton>Undo</TargetButton>)}>Go</TargetButton>"],
    ["a switch", "<TargetSwitch checked={busy} onCheckedChange={copy} />"],
    ["a busy button", "<TargetButton busy={busy} onClick={copy}>Go</TargetButton>"],
    ["an icon button", '<TargetIconButton aria-label="Show"><Plus /></TargetIconButton>'],
    ["a different control in each state", `busy ? <TargetButton>Go</TargetButton> : copy ? <TargetSwitch /> : ${select}`],
    ["a model picker", '<ModelPicker trigger={<TargetIconButton aria-label="Model"><Plus /></TargetIconButton>} />'],
    ["a popover with one of two buttons", popover("{busy ? <TargetButton>Go</TargetButton> : <TargetIconButton />}")],
  ])("allows %s, in a row and under a heading", (_name, control) => {
    expect(row(`control={${control}}`)).toEqual([]);
    expect(row(`columns={[{ headerId: "who", control: ${control} }]}`, "", HEAD)).toEqual([]);
  });

  it("follows a control that the view keeps in a constant", () => {
    const within = (control: string) => view(`${USE} import { TargetSettingsRow } from "../../components/SettingsList.tsx"; import { Loader } from "../../ui/loader.tsx"; export function View({ open }) { const end = ${control}; return <TargetSettingsRow label="a" control={end} />; }`);
    expect(within("open ? <TargetButton>Go</TargetButton> : <TargetIconButton />")).toEqual([]);
    expect(within("open ? <TargetButton>Go</TargetButton> : <Loader />")).toEqual(["settings-row"]);
  });

  it.each([
    ["null in one state", "busy ? null : <TargetButton>Go</TargetButton>"],
    ["undefined in one state", "busy ? <TargetButton>Go</TargetButton> : undefined"],
    ["a condition", "busy && <TargetButton>Go</TargetButton>"],
    ["nothing in a nested state", "busy ? <TargetSwitch /> : copy ? false : <TargetButton>Go</TargetButton>"],
  ])("lets the control of a row go away with %s, but not the control of a column", (_name, control) => {
    expect(row(`control={${control}}`)).toEqual([]);
    expect(row(`columns={[{ headerId: "who", control: ${control} }]}`, "", HEAD)).toEqual(["settings-row"]);
  });

  it("takes every registered part for a control only when UI_ROW_CONTROLS names it", () => {
    const files = { ...UI_PARTS, ...UI_PARTS_TO_BUILD };
    const active = Object.fromEntries(Object.entries(UI_PART_EXPORTS).map(([key, { target = [], shared = [], pending = [] }]) => [key, { target: [...target, ...pending], shared }])) as unknown as typeof UI_PART_EXPORTS;
    const names = Object.entries(active).flatMap(([key, { target = [], shared = [] }]) => [...target, ...shared].map((name) => ({ name, file: files[key as keyof typeof files] })));
    const sources = Object.fromEntries(Object.values(files).map((file) => [file, names.filter((item) => item.file === file).map(({ name }) => `export const ${name} = () => null;`).join("\n")]));
    const allowed = Object.values(UI_ROW_CONTROLS).flat() as string[];
    const write = (name: string): string =>
      name === "Popover" ? popover("<TargetButton>Go</TargetButton>") : (UI_ROW_CONTROLS.opener as readonly string[]).includes(name) ? `<${name} trigger={<TargetButton>Go</TargetButton>} />` : `<${name} />`;
    const parts = names.filter(({ name }) => /^[A-Z]/.test(name) && name !== "TargetSettingsRow");
    const head = names.filter(({ name }) => /^[A-Z]/.test(name)).map(({ name, file }) => `import { ${name} } from "../../../../${file}";`).join(" ");
    const lines = parts.flatMap(({ name }) => [`<TargetSettingsRow label="a" control={${write(name)}} />`, `<TargetSettingsRow label="a" columns={[{ headerId: "who", control: ${write(name)} }]} />`]);
    const View = `${head} export const View = () => <section>${HEAD}\n${lines.join("\n")}\n</section>;`;
    const tree = { ...PARTS, ...sources, [`${CHAT}/screens.ts`]: SCREENS('{ file: "View.tsx", name: "View" }'), [`${CHAT}/View.tsx`]: View };
    const stopped = new Set(checkUiViews(new Map(Object.entries(tree)), active).filter(({ rule }) => rule === "settings-row").map(({ line }) => line - 2));
    expect(parts.length).toBeGreaterThan(100);
    expect(parts.filter((_, i) => !stopped.has(i * 2)).map(({ name }) => name).sort()).toEqual([...allowed].sort());
    expect(parts.filter((_, i) => !stopped.has(i * 2 + 1)).map(({ name }) => name).sort()).toEqual([...allowed].sort());
  });

  const heads = '<header><span id="who">Who</span><span id="what">What</span></header>';
  const columns = (...ids: string[]) => `columns={[${ids.map((id) => `{ headerId: "${id}", control: ${select} }`).join(", ")}]}`;

  it("allows one control under each visible heading", () => {
    expect(row(columns("who", "what"), "", heads)).toEqual([]);
    expect(row(columns("who"), "", '<span id="who"><Plus /> {busy ? "Who" : name}</span>')).toEqual([]);
    const both = (list: string) => view(`${USE} import { TargetSettingsRow } from "../../components/SettingsList.tsx"; import { TargetSelect } from "../../ui/select.tsx"; export const View = ({ rows }) => <section>${list}</section>;`);
    expect(both(`{rows && <>${heads}<TargetSettingsRow label="a" ${columns("who", "what")} /></>}`)).toEqual([]);
    expect(both(`${heads}{rows.map((r) => <TargetSettingsRow key={r} label="a" ${columns("who", "what")} />)}`)).toEqual([]);
  });

  it.each([
    ["no headings", columns("who", "what"), ""],
    ["one heading for two menus", columns("who", "what"), '<span id="who">Who</span>'],
    ["one heading used twice", columns("who", "who"), heads],
    ["another order", columns("what", "who"), heads],
    ["an empty heading", columns("who"), '<span id="who"></span>'],
    ["a heading only for screen readers", columns("who"), '<span id="who" className="sr-only">Who</span>'],
    ["a hidden heading", columns("who"), '<span id="who" hidden>Who</span>'],
    ["a heading in one state", columns("who"), '{busy && <span id="who">Who</span>}'],
    ["a heading that is empty in one state", columns("who"), '<span id="who">{busy ? "Who" : ""}</span>'],
    ["a heading with only an icon", columns("who"), '<span id="who"><Plus /></span>'],
    ["a value as well", `value={name} ${columns("who")}`, heads],
    ["two controls in one column", `columns={[{ headerId: "who", control: <>${select}${select}</> }]}`, heads],
    ["an empty column", 'columns={[{ headerId: "who", control: null }]}', heads],
    ["columns from props", "columns={rows}", heads],
    ["a column that goes away", `columns={[{ headerId: "who", control: ${select} }, busy && { headerId: "what", control: ${select} }]}`, heads],
    ["a column that turns into nothing", `columns={[busy ? { headerId: "who", control: ${select} } : undefined]}`, heads],
    ["a control taken away in one state", `columns={[{ headerId: "who", control: ${select}, ...(busy ? { control: null } : {}) }]}`, heads],
    ["a control spread in one state", `columns={[{ headerId: "who", ...(busy ? { control: ${select} } : {}) }]}`, heads],
    ["columns that go away", `{...(busy ? { ${columns("who").replace("columns={", "columns: ").slice(0, -1)} } : {})}`, heads],
  ])("stops columns with %s", (_name, props, around) => {
    expect(row(props, "", around)).toEqual(["settings-row"]);
  });

  const groupTitle = (...items: string[]) => `<GroupTitle name="Groups" columns={[${items.join(", ")}]} />`;
  const headed = (id: string, label = `"${id}"`) => `{ id: "${id}", label: ${label} }`;

  it("sees the headings that a group title draws over its rows", () => {
    expect(row(columns("who", "what"), "", groupTitle(headed("who"), headed("what")))).toEqual([]);
    expect(row(columns("who"), "", `<header>${groupTitle(headed("who", "name"))}</header>`)).toEqual([]);
  });

  it.each([
    ["one heading missing", columns("who", "what"), groupTitle(headed("who"))],
    ["another order", columns("what", "who"), groupTitle(headed("who"), headed("what"))],
    ["an empty heading", columns("who"), groupTitle(headed("who", '""'))],
    ["a heading that is empty in one state", columns("who"), groupTitle(headed("who", 'busy ? "Who" : ""'))],
    ["a heading in one state", columns("who"), groupTitle(`busy && ${headed("who")}`)],
    ["a title in one state", columns("who"), `{busy && ${groupTitle(headed("who"))}}`],
    ["a hidden title", columns("who"), `<div hidden>${groupTitle(headed("who"))}</div>`],
    ["headings that cannot be read", columns("who"), '<GroupTitle name="Groups" columns={rows} />'],
    ["a heading without a label", columns("who"), groupTitle('{ id: "who", text: "Who" }')],
    ["the same list on another part", columns("who"), groupTitle(headed("who")).replace("GroupTitle", "Row")],
  ])("stops columns under a group title with %s", (_name, props, around) => {
    expect(row(props, "", around)).toContain("settings-row");
  });

  const who = '<span id="who">Who</span>';
  it.each([
    ["a sibling that hides", `<header hidden>Other</header><header>${who}</header>`],
    ["hidden={false}", `<header hidden={false} aria-hidden="false">${who}</header>`],
    ["a false spread", `<header {...{ hidden: false }}>${who}</header>`],
    ["hidden turned off by a later spread", `<header hidden {...{ hidden: undefined }}>${who}</header>`],
    ["hidden={false} on itself", '<span id="who" hidden={false}>Who</span>'],
    ["an id that is spread", '<span {...{ id: "who" }}>Who</span>'],
    ["hidden text beside visible text", '<span id="who"><span hidden>Other</span>Who</span>'],
    ["the same heading in both states", `{busy ? <header>${who}</header> : <footer>${who}</footer>}`],
    ["a wrapper that changes its layout", `<header className={busy ? "flex" : "grid"}>${who}</header>`],
  ])("sees a heading with %s", (_name, around) => {
    expect(row(columns("who"), "", around)).toEqual([]);
  });

  it.each([
    ["under a hidden ancestor", `<header hidden>${who}</header>`],
    ["two levels under a hidden ancestor", `<div hidden><header>${who}</header></div>`],
    ["under an ancestor hidden from assistive technology", `<header aria-hidden="true">${who}</header>`],
    ["under an ancestor hidden by a spread", `<div {...{ hidden: true }}><header>${who}</header></div>`],
    ["under an ancestor that a spread hides in one state", `<header {...(busy ? { hidden: true } : {})}>${who}</header>`],
    ["under an ancestor that hides in one state", `<header hidden={busy}>${who}</header>`],
    ["under a class that hides", `<header className="sr-only">${who}</header>`],
    ["under a class that hides on small screens", `<header className={busy ? "max-md:hidden" : "flex"}>${who}</header>`],
    ["hidden by a spread on itself", '<span {...{ hidden: true }} id="who">Who</span>'],
    ["with an id that a spread replaces", '<span id="who" {...(busy ? { id: "what" } : {})}>Who</span>'],
    ["with another id in one state", '<span id={busy ? "who" : "what"}>Who</span>'],
    ["whose only text is hidden", '<header id="who"><span hidden>Who</span></header>'],
    ["whose only text is hidden in one state", '<header id="who"><span hidden={busy}>Who</span></header>'],
    ["whose text is a blank constant", '<header id="who">{" "}{``}</header>'],
    ["whose hidden state swaps places", `{busy ? <header hidden>${who}</header> : <header>${who}</header>}`],
    ["that is written twice", `${who}${who}`],
    ["inside a part that may keep it closed", `<TargetButton>${who}</TargetButton>`],
  ])("does not count a heading %s", (_name, around) => {
    expect(row(columns("who"), "", around)).toEqual(["settings-row"]);
  });

  const title = (text: string, before = "") => row(columns("who"), before, `<span id="who">{${text}}</span>`);
  it.each(["name", '"Who"', 'name ?? "Who"', 'busy ? "Who" : name', "String(!busy)", "`${rows.length > 0}`", "rows.length", "0", "-1", "typeof name", "Number(busy)", "name.trim()", "<>{!busy}Who</>", "[busy === true, name]"])("takes %s for text in a heading", (text) => {
    expect(title(text)).toEqual([]);
  });

  it.each([
    "!busy", "!!name", "busy === true", "rows.length > 0", '"a" in rows', "Boolean(busy)", "rows?.includes(name)", "void 0", '() => "Who"',
    'busy ? "Who" : !busy', 'busy ? "Who" : undefined', '!name || "Who"', 'true || "Who"', 'false ?? "Who"', 'rows.length > 0 && "Who"', "[!busy, null]", "<>{!busy}</>", "(!busy as boolean)",
  ])("does not take %s for text, since React shows no boolean, function or nothing", (text) => {
    expect(title(text)).toEqual(["settings-row"]);
  });

  it("follows a name to a boolean, and leaves a value it cannot know alone", () => {
    expect(title("isBusy", "const isBusy = 1 > 0;")).toEqual(["settings-row"]);
    expect(title("state.on", "const state = { on: !globalThis.name };")).toEqual(["settings-row"]);
    expect(title("Boolean(name)", 'const Boolean = (text) => text + "!";')).toEqual([]);
    expect(title("busy")).toEqual([]);
    expect(title("TEXT.test(name)", "const TEXT = /a/;")).toEqual(["settings-row"]);
  });

  const PARTLY = 'function label(on) { if (on) return "Who"; }';
  it.each([
    ["an if", PARTLY],
    ["an else if", 'function label(on) { if (on === 1) return "Who"; else if (on) return "Name"; }'],
    ["a bare return", 'function label(on) { if (on) return "Who"; return; }'],
    ["an if in an arrow function", 'const label = (on) => { if (on) return "Who"; };'],
    ["a switch without a default", 'function label(on) { switch (on) { case 1: return "Who"; case 2: return "Name"; } }'],
    ["a case that breaks", 'function label(on) { switch (on) { case 1: if (on) break; default: return "Who"; } }'],
    ["a last case that goes on", 'function label(on) { switch (on) { default: return "Who"; case 1: on.go(); } }'],
    ["a catch", 'function label(on) { try { return on.name; } catch { on.go(); } }'],
    ["a try whose block goes on", 'function label(on) { try { on.go(); } catch { return "Who"; } finally { on.go(); } }'],
    ["a finally that breaks", 'function label(on) { switch (on) { default: try { return "Who"; } finally { if (on) break; } } }'],
    ["a loop", 'function label(on) { for (const item of on) return "Who"; }'],
    ["no return at all", "function label() {}"],
    ["a return that belongs to a nested function", 'function label(on) { const pick = () => { return "Who"; }; if (on) return pick(); }'],
    ["another function that ends without a return", 'function part(on) { if (on) return "Who"; } function label(on) { return part(on); }'],
    ["a call of itself", 'function label(on) { if (on > 1) return label(on - 1); if (on) return label(on - 2); }'],
  ])("does not take a function for text when it can end without one after %s", (_name, before) => {
    expect(title("label(busy)", before)).toEqual(["settings-row"]);
  });

  it.each([
    ["an if and an else", 'function label(on) { if (on) { return "Who"; } else { return "Name"; } }'],
    ["a return after the if", 'function label(on) { if (on) return "Who"; return "Name"; }'],
    ["a throw", 'function label(on) { if (on) return "Who"; throw new Error("no"); }'],
    ["a switch with a default", 'function label(on) { switch (on) { case 1: case 2: { return "Who"; } default: return "Name"; } }'],
    ["a return after a switch", 'function label(on) { switch (on) { case 1: return "Who"; case 2: break; } return "Name"; }'],
    ["a try and a catch", 'function label(on) { try { return on.name; } catch { return "Who"; } }'],
    ["a finally", 'function label(on) { try { on.go(); } finally { return "Who"; } }'],
    ["a return after a loop", 'function label(on) { for (const item of on) if (item) return "Name"; return "Who"; }'],
    ["a nested function that returns in one state", 'function label(on) { const isOn = (item) => { if (item) return true; }; return on.some(isOn) ? "Who" : "Name"; }'],
    ["a value it cannot know", "function label(on) { return on; }"],
    ["calls of itself", 'function label(on) { if (on > 1) return label(on - 1); if (on) return label(on - 2); return "Who"; }'],
  ])("takes a function for text when every way through it ends in one, with %s", (_name, before) => {
    expect(title("label(busy)", before)).toEqual([]);
  });

  const LABELS = `import { useCallback, useMemo } from "react"; ${PARTLY} const whole = (on) => on ? "Who" : "Name";
    const alias = label; const labels = { who: label, name: whole }; const kept = useCallback((on) => { if (on) return "Who"; }, []);
    const once = useMemo(() => label(name), []); const always = useMemo(() => whole(name), []);`;
  it.each([
    "alias(busy)", "labels.who(busy)", "labels[name](busy)", "(busy ? label : whole)(name)", "(busy ? label : control)(name)", "kept(busy)", "once", "[label(busy)]", "<>{label(busy)}</>",
    'busy ? "Who" : label(name)', 'label(busy) && "Who"', "label(busy) ?? undefined", '(() => { if (busy) return "Who"; })()', "label", "{ who: label(busy), name }[copy]", '`${busy ? "" : name}`',
  ])("follows %s to the state without text", (text) => {
    expect(title(text.startsWith("{") ? `(${text})` : text, LABELS)).toEqual(["settings-row"]);
  });

  it.each(["whole(busy)", "labels.name(busy)", "(busy ? whole : control)(name)", "always", 'label(busy) ?? "Name"', 'label(busy) || "Name"', '"" || "Who"', "control.label(busy)", "(() => name)()"])("keeps %s, which has text or may have it in every state", (text) => {
    expect(title(text, LABELS)).toEqual([]);
  });

  it("takes useMemo and useCallback for what they are only when they come from React", () => {
    const partly = '{useMemo(() => { if (busy) return "Who"; }, [])}';
    const from = (file: string) => row(columns("who"), `import { useMemo } from "${file}";`, `<span id="who">${partly}</span>`, { "src/web/data.ts": 'export const useMemo = () => "Who";' });
    expect(from("react")).toEqual(["settings-row"]);
    expect(from("../../data.ts")).toEqual([]);
    expect(title("draw(name)", 'import { useMemo } from "react"; const draw = (useMemo) => useMemo(() => { if (globalThis.name) return "Who"; });')).toEqual([]);
  });

  it("does not follow a function anywhere but in a heading", () => {
    expect(row("control={draw()}", `const draw = () => ${select};`)).toEqual(["registry", "settings-row"]);
    expect(row(`columns={[{ headerId: "who", control: draw() }]}`, `const draw = () => ${select};`, '<span id="who">Who</span>')).toEqual(["registry", "settings-row"]);
    expect(row("control={<TargetButton {...draw()}>Go</TargetButton>}", "const draw = () => ({ disabled: true });")).toEqual(["spread"]);
  });

  it("knows that a regex literal only answers yes or no, and says nothing about other methods with that name", () => {
    for (const text of ["/a/.test(name)", "!/a/.test(name)", "(busy ? /a/ : /b/i).test(name)", 'busy ? "Who" : /a/.test(name)']) expect(title(text), text).toEqual(["settings-row"]);
    for (const text of ["name.test(busy)", "control.test(name)", "(busy ? /a/ : control).test(name)", "/a/.exec(name)", "String(/a/.test(name))", "/a/.test(name) ? name : copy"]) expect(title(text), text).toEqual([]);
    expect(title("reader.test(name)", "const reader = { test: (text) => text };")).toEqual([]);
  });

  const inColumn = (control: string) => row(`columns={[{ headerId: "who", control: ${control} }]}`, "", who);
  const inPopover = (trigger: string, attributes = "asChild") => `<Popover><PopoverTrigger ${attributes}>${trigger}</PopoverTrigger><TargetPopoverContent>Hi</TargetPopoverContent></Popover>`;
  const SHOWN = "<TargetButton>Go</TargetButton>";
  it.each([
    "hidden", "hidden={true}", "hidden={busy}", "{...{ hidden: true }}", "{...(busy ? { hidden: true } : {})}", "hidden={false} {...{ hidden: true }}", 'aria-hidden="true"',
  ])("counts a control with %s as missing where the row needs one", (attributes) => {
    const button = `<TargetButton ${attributes}>Go</TargetButton>`;
    for (const control of [button, `<TargetIconButton ${attributes} aria-label="Go" />`, `<TargetSelect ${attributes} label="Mode" />`, `<TargetSwitch ${attributes} />`, `busy ? ${SHOWN} : ${button}`]) {
      expect(inColumn(control), control).toEqual(["settings-row"]);
    }
    for (const opener of [`<Menu trigger={${button}} />`, `<ModelPicker trigger={${button}} />`, inPopover(button), inPopover(SHOWN, `asChild ${attributes}`)]) {
      expect(inColumn(opener), opener).toEqual(["settings-row"]);
      expect(row(`control={${opener}}`), opener).toEqual(["settings-row"]);
    }
    expect(row(`control={${button}}`)).toEqual([]);
  });

  it.each(["hidden={false}", "hidden={undefined}", "hidden {...{ hidden: false }}", "{...{ hidden: true }} hidden={false}", 'aria-hidden="false"', "disabled={busy}", "busy={busy}", '{...commandListProps("list")}'])("keeps a control with %s", (attributes) => {
    const button = `<TargetButton ${attributes}>Go</TargetButton>`;
    for (const control of [button, `<Menu trigger={${button}} />`, inPopover(button)]) expect(inColumn(control), control).toEqual([]);
  });

  const H = 'commandListProps("people", null)';
  it.each([
    `hidden {...${H}}`, `{...${H}} hidden`, `aria-hidden="true" {...${H}}`, `hidden {...(busy ? ${H} : {})}`, `hidden {...(busy ? ${H} : { hidden: false })}`, `hidden {...(busy && ${H})}`,
    `hidden {...${H}} {...${H}}`, `hidden {...{ hidden: false }} {...(busy ? { hidden: true } : ${H})}`, "hidden {...listed}", `{...{ hidden: true }} {...${H}}`,
  ])("still counts a control with %s as missing, since the helper of a part writes no such attribute", (attributes) => {
    const button = `<TargetButton ${attributes}>Go</TargetButton>`;
    const listed = `const listed = ${H};`;
    const within = (control: string) => row(`columns={[{ headerId: "who", control: ${control} }]}`, listed, who);
    for (const control of [button, `<Menu trigger={${button}} />`, inPopover(button), inPopover(SHOWN, `asChild ${attributes}`)]) expect(within(control), control).toEqual(["settings-row"]);
    expect(row(`control={${button}}`, listed)).toEqual([]);
  });

  it.each([`hidden {...${H}} {...{ hidden: false }}`, `hidden {...{ hidden: false }} {...${H}}`, `{...${H}} hidden={false}`, `disabled {...${H}}`, `{...(busy ? ${H} : {})}`])("keeps a control with %s, where a later value or nothing hides it", (attributes) => {
    const button = `<TargetButton ${attributes}>Go</TargetButton>`;
    for (const control of [button, `<Menu trigger={${button}} />`, inPopover(button), inPopover(SHOWN, `asChild ${attributes}`)]) expect(inColumn(control), control).toEqual([]);
  });

  it("keeps the trigger and the columns that a view writes before the helper of a part", () => {
    expect(inColumn(`<Menu trigger={${SHOWN}} {...${H}} />`)).toEqual([]);
    expect(inColumn(`<Menu trigger={null} {...${H}} />`)).toEqual(["settings-row", "trigger"]);
    expect(row(`${columns("who")} {...${H}}`, "", who)).toEqual([]);
    expect(row(`${columns("what")} {...${H}}`, "", who)).toEqual(["settings-row"]);
  });

  /** Lets the helper of the menu part give back something else. */
  const helped = (result: string, control: string, more = "") =>
    row(`columns={[{ headerId: "who", control: ${control} }]}`, "const isOff = false;", who, { "src/web/ui/menu.tsx": `export const Menu = () => <div />; export const MenuItem = () => <div />; ${more} export function commandListProps(id, active) { ${result} }` });
  it.each<[string, string, string[], string?]>([
    ["turns hidden off", "return { hidden: false };", []],
    ["turns hidden off through a constant of its own", "return { hidden: isOff };", [], "const isOff = undefined;"],
    ["turns hidden off in one state", "return { ...(active ? { hidden: false } : {}) };", ["settings-row"]],
    ["turns hidden off before one of two returns", "if (active) return { hidden: false }; return { role: id };", ["settings-row"]],
    ["turns hidden off after one of two returns", "if (active) return { role: id }; return { hidden: false };", ["settings-row"]],
    ["can end without a result", "if (active) return { hidden: false };", ["settings-row"]],
    ["passes a value on", "return { hidden: active };", ["settings-row"]],
    ["reads a name that the view also has", "return { hidden: isOff };", ["settings-row"], "const isOff = true;"],
  ])("reads the helper where it is declared when it %s", (_name, result, expected, more) => {
    expect(helped(result, `<TargetButton hidden {...${H}}>Go</TargetButton>`, more)).toEqual(expected);
  });

  it("refuses the helper of a part whose attributes cannot be read, and one that hides or fills the control", () => {
    for (const result of ["return id;", "return { ...id };", "return { [id]: true };", "if (active) return id; return {};"]) expect(helped(result, `<TargetButton {...${H}}>Go</TargetButton>`), result).toEqual(["spread"]);
    for (const result of ["return { hidden: true };", 'return { "aria-hidden": "true" };', 'return { className: "hidden" };', "let isOff = id; return { className: isOff };"]) expect(helped(result, `<TargetButton {...${H}}>Go</TargetButton>`), result).toEqual(["settings-row"]);
    const others = { "src/web/ui/menu.tsx": "export const Menu = () => <div />; export const MenuItem = (id) => ({ role: id }); export const looseProps = (id) => ({ role: id }); export const commandListProps = (id) => ({ role: id });" };
    const spread = (call: string, before = "") => row(`control={<TargetButton {...${call}}>Go</TargetButton>}`, before, "", others);
    expect(spread("commandListProps(name)")).toEqual([]);
    expect(spread("MenuItem(name)")).toEqual(["spread"]);
    expect(spread("looseProps(name)", 'import { looseProps } from "../../ui/menu.tsx";')).toEqual(["import", "spread"]);
    expect(spread("commandListProps(name)", "export const useList = (commandListProps) => commandListProps;")).toEqual(["spread"]);
    const onRow = (result: string) => row(`{...${H}}`, "", "", { "src/web/ui/menu.tsx": `export const Menu = () => <div />; export const MenuItem = () => <div />; export const commandListProps = (id) => (${result});` });
    expect(onRow("{ role: id }")).toEqual([]);
    for (const result of ["{ control: id }", "{ columns: id }", "{ children: id }", "{ inlineAction: id }"]) expect(onRow(result), result).toEqual(["settings-row"]);
  });

  it("still refuses a hidden part that is no control", () => {
    expect(row("control={<Loader hidden />}")).toEqual(["settings-row"]);
    expect(row("value={<Loader />} control={<TargetButton hidden={!busy}>Cancel</TargetButton>}")).toEqual([]);
  });

  /** A view with other components of the same file, each registered as a screen. */
  const screen = (jsx: string, before = "", css = "", extra: Record<string, string> = {}) =>
    check({
      [`${CHAT}/screens.ts`]: SCREENS([...(before + "function View(").matchAll(/function ([A-Z]\w*)\(/g)].map(([, name]) => `{ file: "View.tsx", name: "${name}" }`).join(", ")),
      [`${CHAT}/View.tsx`]: `import { useMemo } from "react"; import { TargetSettingsRow } from "../../components/SettingsList.tsx"; import { TargetSelect } from "../../ui/select.tsx";
        ${before.replaceAll(/function (?=[A-Z])/g, "export function ")} export function View({ rows, busy, open }) { ${jsx} }`,
      [`${CHAT}/layout.css`]: css,
      [`${CHAT}/index.tsx`]: 'import "./layout.css"; export { View } from "./View.tsx";',
      ...extra,
    });
  const line = `<TargetSettingsRow label="a" ${columns("who")} />`;
  const list = `rows.map((r) => <TargetSettingsRow key={r} label="a" ${columns("who")} />)`;
  const Line = `function Line() { return ${line}; }`;
  const Group = "function Group({ children }) { return <section>" + who + "<div>{children}</div></section>; }";

  it.each([
    ["one ancestor that hides both", `return <section hidden={!open}>${who}${line}</section>;`, ""],
    ["a list in a constant", `const list = ${list}; return <section>${who}{list.length > 0 && list}</section>;`, ""],
    ["a remembered list", `const list = useMemo(() => ${list}, [rows]); const all = useMemo(() => list, [list]); return <section>${who}{all}</section>;`, ""],
    ["a function that draws the row", `const draw = () => ${line}; return <section>${who}{draw()}</section>;`, ""],
    ["a row component", `return <section>${who}{rows.map((r) => <Line key={r} />)}</section>;`, Line],
    ["a heading component", `return <section><Head />${line}</section>;`, `function Head() { return <header>${who}</header>; }`],
    ["a heading constant", `const head = <header>${who}</header>; return <section>{head}${line}</section>;`, ""],
    ["a heading component with two returns", `return <section><Head open={open} />${line}</section>;`, `function Head({ open }) { if (open) { return <header>${who}</header>; } else return ${who}; }`],
    ["a component that puts the heading around its children", `return <Group>${line}</Group>;`, Group],
    ["a heading handed to a component", `return <section><Box>${who}</Box>${line}</section>;`, "function Box({ children }) { return <header>{children}</header>; }"],
    ["a list that is also counted elsewhere", `const list = ${list}; const count = useMemo(() => list.length, [list]); return busy ? <p>{count}{list.length}</p> : <section>${who}{list}</section>;`, ""],
    ["two states that both have it", `return busy ? <section>${who}${line}</section> : <section>${who}{${list}}</section>;`, ""],
  ])("finds the heading beside %s", (_name, jsx, before) => {
    expect(screen(jsx, before)).toEqual([]);
  });

  it.each([
    ["a constant that nothing shows", `const head = ${who}; return <section>${line}</section>;`, ""],
    ["a second one after the row", `return <section>${who}${line}<footer>${who}</footer></section>;`, ""],
    ["a component that nothing shows with the row", `return <section>${line}</section>;`, `function Head() { return ${who}; }`],
    ["the other state", `return busy ? <section>${line}</section> : <section>${who}</section>;`, ""],
    ["one of the two uses of a row component", `return busy ? <section>${who}<Line /></section> : <section><Line /></section>;`, Line],
    ["a hidden use of a heading component", `return <section><div hidden><Head /></div>${line}</section>;`, `function Head() { return ${who}; }`],
    ["a heading component that returns early", `return <section><Head open={open} />${line}</section>;`, `function Head({ open }) { if (!open) return null; return ${who}; }`],
    ["a heading component that ends without one", `return <section><Head open={open} />${line}</section>;`, `function Head({ open }) { if (open) return ${who}; }`],
    ["a component that ends without its children", `return <section><Box open={open}>${who}</Box>${line}</section>;`, "function Box({ open, children }) { if (open) return <header>{children}</header>; }"],
    ["a component that hides its children", `return <section><Box>${who}</Box>${line}</section>;`, "function Box({ children }) { return <header hidden>{children}</header>; }"],
    ["a component that hides its heading", `return <Group>${line}</Group>;`, Group.replace("<span", "<span hidden")],
    ["a component whose children are hidden text", `return <section><span id="who"><Box><p hidden>Who</p></Box></span>${line}</section>;`, "function Box({ children }) { return <span>{children}</span>; }"],
  ])("does not take the heading from %s", (_name, jsx, before) => {
    expect(screen(jsx, before)).toEqual(["settings-row"]);
  });

  it("asks for the heading in every file that takes the row component", () => {
    const jsx = `return <section>${who}<Line /></section>;`;
    const Other = { [`${CHAT}/Other.tsx`]: 'import { Line } from "./View.tsx"; export const useLine = () => Line;' };
    expect(screen(jsx, Line)).toEqual([]);
    expect(screen(jsx, Line, "", Other)).toContain("settings-row");
  });

  it("does not count a heading that the area's own layout.css takes off the screen", () => {
    const css = (value: string) => `[data-look="new"][data-area="chat"] .nc-list .nc-head { gap: 0.625rem; display: ${value}; }`;
    const jsx = `return <section className="nc-list"><header className="nc-head">${who}</header>${line}</section>;`;
    expect(screen(jsx, "", css("grid"))).toEqual([]);
    expect(screen(jsx, "", css("none"))).toEqual(["settings-row"]);
  });

  it.each([
    ["a written trigger", '<Menu trigger={<TargetButton>Go</TargetButton>} />', []],
    ["a trigger that is always spread", '<Menu {...{ trigger: <TargetButton>Go</TargetButton> }} />', []],
    ["a trigger that a spread takes away", '<Menu trigger={<TargetButton>Go</TargetButton>} {...(busy ? { trigger: null } : {})} />', ["settings-row"]],
    ["a trigger spread in one state", '<Menu {...(busy ? { trigger: <TargetButton>Go</TargetButton> } : {})} />', ["settings-row"]],
  ])("reads the final value of an attribute for %s", (_name, control, expected) => {
    expect(row(`control={${control}}`).filter((rule) => rule === "settings-row")).toEqual(expected);
  });
});

describe("areas and their lists", () => {
  const good = "export const View = () => <p>Hi</p>;";
  const list = (entries: string, files: Record<string, string> = {}) => check({ [`${CHAT}/screens.ts`]: SCREENS(entries), ...files });
  const entry = '{ file: "View.tsx", name: "View" }';

  it("accepts four areas with empty lists", () => {
    expect(check(Object.fromEntries(Object.values(UI_AREAS).map(({ dir }) => [`${dir}/screens.ts`, SCREENS("")])))).toEqual([]);
  });

  it.each<[string, string, Record<string, string>]>([
    ["a missing file", '{ file: "Gone.tsx", name: "View" }', {}],
    ["a path out of the area", '{ file: "../settings/View.tsx", name: "View" }', { "src/web/next/settings/View.tsx": good }],
    ["a path that is not normal", '{ file: "./View.tsx", name: "View" }', { [`${CHAT}/View.tsx`]: good }],
    ["an entry listed twice", `${entry}, ${entry}`, { [`${CHAT}/View.tsx`]: good }],
    ["a missing name", '{ file: "View.tsx", name: "Other" }', { [`${CHAT}/View.tsx`]: good }],
    ["a name that is exported as another", entry, { [`${CHAT}/View.tsx`]: "const Inner = () => <p>Hi</p>; export { Inner as View };" }],
    ["a name from another file", entry, { [`${CHAT}/View.tsx`]: 'export { TargetButton as View } from "../../ui/button.tsx";' }],
    ["the name of a part", '{ file: "View.tsx", name: "Row" }', { [`${CHAT}/View.tsx`]: good.replace("View", "Row") }],
    ["an extra field", '{ file: "View.tsx", name: "View", skip: true }', { [`${CHAT}/View.tsx`]: good }],
    ["an entry from a variable", "...more", {}],
  ])("stops %s", (_name, entries, files) => {
    expect(list(entries, files)).toContain("next/chat/screens.ts registry");
  });

  it("stops a missing list and files that no list explains", () => {
    expect(list(entry, { [`${CHAT}/View.tsx`]: good, [`${CHAT}/screens.ts`]: `${SCREENS("")} export const more = 1;` })).toContain("next/chat/screens.ts registry");
    expect(list("", { [`${CHAT}/View.tsx`]: good })).toEqual(["registry"]);
    expect(list(entry, { [`${CHAT}/View.tsx`]: `${good} const Cell = () => <li>a</li>;` })).toEqual(["registry"]);
    expect(list("", { [`${CHAT}/other.css`]: "", [`${CHAT}/star.svg`]: "" })).toEqual(["next/chat/other.css file", "next/chat/star.svg file"]);
  });

  it("stops a view that only renames a part", () => {
    const wrap = (code: string) => view(`import { TargetButton } from "../../ui/button.tsx"; import { useRows } from "../../data.ts"; ${code}`);
    expect(wrap("export const View = (props) => <TargetButton {...props} />;")).toContain("alias");
    expect(wrap("export const View = ({ children, onClick }) => <TargetButton onClick={onClick}>{children}</TargetButton>;")).toEqual(["alias"]);
    expect(wrap('export const View = ({ children }) => <div className="flex"><TargetButton kind="main">{children}</TargetButton></div>;')).toEqual(["alias"]);
    expect(wrap("export const View = memo((props) => <TargetButton onClick={props.go}>{props.text}</TargetButton>);".replace("export", 'import { memo } from "react"; export'))).toEqual(["alias"]);
    expect(wrap("export const View = ({ onClick }) => <TargetButton onClick={onClick}>Add project</TargetButton>;")).toEqual([]);
    expect(wrap("export const View = () => { const rows = useRows(); return <TargetButton>{rows.name}</TargetButton>; };")).toEqual([]);
  });

  it("lets one area use another only through its index", () => {
    const settings = {
      "src/web/next/settings/screens.ts": SCREENS('{ file: "Pane.tsx", name: "Pane" }'),
      "src/web/next/settings/Pane.tsx": "export const Pane = () => <p>Hi</p>;",
      "src/web/next/settings/index.tsx": 'export { Pane } from "./Pane.tsx";',
    };
    const use = (from: string, files = settings) => view(`import { Pane } from "${from}"; export const View = () => <section>Text<Pane /></section>;`, files);
    expect(use("../settings/index.tsx")).toEqual([]);
    expect(use("../settings/Pane.tsx")).toEqual(["area"]);
    expect(use("../settings/index.tsx", { ...settings, "src/web/next/settings/screens.ts": SCREENS("") })).toEqual(expect.arrayContaining(["next/settings/Pane.tsx registry", "tag"]));
    expect(use("../settings/index.tsx", { ...settings, "src/web/next/settings/index.tsx": 'export * from "./Pane.tsx";' })).toContain("next/settings/index.tsx import");
    expect(view(good, { ...settings, "src/web/next/settings/index.tsx": 'export { Pane as Other } from "./Pane.tsx";' })).toEqual(["next/settings/index.tsx alias"]);
    expect(view(good, { [`${CHAT}/logic.ts`]: 'export { Pane } from "../settings/Pane.tsx";', ...settings })).toEqual(["next/chat/logic.ts area"]);
  });
});

describe("the layout file of an area", () => {
  const root = '[data-look="new"][data-area="chat"]';
  const css = (source: string) =>
    view('export const View = () => <p className="nc-row">Hi</p>;', { [`${CHAT}/index.tsx`]: 'import "./layout.css"; export { View } from "./View.tsx";', [`${CHAT}/layout.css`]: `${root} .nc-row { display: flex; }\n${source}` });
  const rule = (declaration: string) => css(`${root} .nc-row { ${declaration} }`);

  it("allows layout, standard spacing and size queries", () => {
    expect(css(`
      /* two columns */
      ${root} .nc-row > .nc-cell, ${root} .nc-row.nc-wide { display: grid; grid-template-columns: minmax(0, 1fr) var(--t-columns-right); gap: 0.625rem var(--t-row-gap); padding: 0 0.75rem; min-height: 0; }
      @media (max-width: 60rem) { ${root} .nc-row { flex-direction: column; overflow-y: auto; height: calc(100% - 3.5rem); } }
      @container (min-width: 20rem) { ${root} .nc-row { inset-inline-start: 0 } }`)).toEqual([]);
  });

  it.each([
    ".nc-row { display: flex; }", '[data-look="new"] .nc-row { display: flex; }', `${root} { display: flex; }`, `${root} .t-button { display: flex; }`, `${root} .nc-row .nw-row { display: flex; }`,
    `${root} .nc-row > * { display: flex; }`, `${root} .nc-row button { display: flex; }`, `${root} .nc-row:hover { display: flex; }`, `${root} .nc-row::before { display: flex; }`,
    `${root} .nc-row [data-x] { display: flex; }`, `${root} .nc-row, body { display: flex; }`, '[data-look="new"][data-area="workbench"] .nc-row { display: flex; }', "@import url(x.css) {}", "@layer base { }",
    `${root} .nc-row { .nc-cell { display: flex; } }`, "@supports (display: grid) { }",
  ])("stops the selector %s", (source) => {
    expect(css(source)).toContain("next/chat/layout.css css-selector");
  });

  it.each(["color: red", "background: none", "font-size: 1rem", "border: 0", "border-radius: 4px", "box-shadow: none", "opacity: 0.5", "content: none", "--x: 1rem", "all: unset", "transition: none", "transform: none", "outline: 0", "line-height: 1"])(
    "stops the property %s", (declaration) => {
      expect(rule(declaration)).toEqual(["next/chat/layout.css css-property"]);
    },
  );

  it.each(["gap: 13px", "gap: 0.3rem", "gap: var(--t-ink)", "gap: var(--space)", "display: flex !important", "width: env(x)", "padding: -1rem", "width: 50vw"])("stops the value %s", (declaration) => {
    expect(rule(declaration)).toEqual(["next/chat/layout.css css-value"]);
  });

  it.each([`${root} .nc-row { display: flex;`, `${root} .nc-row { display }`, "nonsense", '@import "x.css";', `} ${root} .nc-row { }`])("fails when it cannot read %s", (source) => {
    expect(css(source)).toContain("next/chat/layout.css css-parse");
  });

  it("must be loaded by the index of its own area", () => {
    const files = { [`${CHAT}/layout.css`]: "" };
    expect(check(files)).toEqual(["next/chat/layout.css file"]);
    expect(check({ ...files, [`${CHAT}/index.tsx`]: 'import "./layout.css";' })).toEqual([]);
    expect(check({ ...files, "src/web/next/settings/index.tsx": 'import "../chat/layout.css";' })).toEqual(expect.arrayContaining(["next/settings/index.tsx area", "next/settings/index.tsx import"]));
  });
});

describe("desktop and mobile boundaries", () => {
  const entry = { "src/web/next/index.tsx": 'import { lazy, Suspense } from "react"; const Chat = lazy(() => import("./chat/index.tsx")); export const Desktop = () => <div data-look="new" data-area="chat"><Suspense><Chat /></Suspense></div>;' };
  const chat = { [`${CHAT}/index.tsx`]: "export const ready = true;" };

  it("lets only the app load the desktop entry, on demand", () => {
    const from = (file: string, code: string) => check({ ...entry, ...chat, [file]: code });
    expect(from("src/web/App.tsx", 'export const open = () => import("./next/index.tsx");')).toEqual([]);
    expect(from("src/web/App.tsx", 'import { Desktop } from "./next/index.tsx"; export const App = Desktop;')).toEqual(["App.tsx entry"]);
    expect(from("src/web/App.tsx", 'export const open = () => import("./next/chat/index.tsx");')).toEqual(["App.tsx entry"]);
    expect(from("src/web/mobile/Page.tsx", 'export const open = () => import("../next/index.tsx");')).toEqual(["mobile/Page.tsx entry"]);
    expect(from("src/web/helper.ts", 'export { ready } from "./next/chat/index.tsx";')).toEqual(["helper.ts entry"]);
    expect(from("src/web/helper.ts", 'export type { X } from "./next/chat/index.tsx"; import type { Y } from "./next/chat/index.tsx";')).toEqual([]);
    expect(from("src/web/helper.ts", 'export const all = import.meta.glob("./next/**");')).toEqual(["helper.ts entry"]);
  });

  it("keeps desktop registries out of startup and phone code", () => {
    const from = (file: string, code: string) => check({ ...entry, ...chat, [file]: code });
    expect(from("src/web/main.tsx", 'import { screens } from "./next/chat/screens.ts"; export const n = screens.length;')).toEqual(["main.tsx entry"]);
    expect(from("src/web/App.tsx", 'import { screens } from "./next/chat/screens.ts"; export const n = screens.length;')).toEqual(["App.tsx entry"]);
    expect(from("src/web/mobile/Page.tsx", 'export { screens } from "../next/chat/screens.ts";')).toEqual(["mobile/Page.tsx entry"]);
    expect(from("src/web/main.tsx", 'import { Chat } from "./next/chat/index.tsx"; export const App = Chat;')).toEqual(["main.tsx entry"]);
    expect(from("src/web/main.tsx", 'export const open = () => import("./next/index.tsx");')).toEqual(["main.tsx entry"]);
    expect(from("src/web/main.tsx", 'export const open = () => import("./next/chat/screens.ts");')).toEqual(["main.tsx entry"]);
  });

  it("keeps recovery parts inside the desktop branch, including before the entry loads", () => {
    const shell = `import { Loader } from "./ui/loader.tsx";
      import { Button, TargetButton } from "./ui/button.tsx";
      function DesktopRecovery() { return <Loader />; }
      function Desktop() { return <DesktopRecovery />; }
      export function App() { return !mobile ? <Desktop /> : <Button />; }`;
    const scan = (source: string) => check({ "src/web/App.tsx": source });
    expect(scan(shell)).toEqual([]);
    for (const code of [shell.replace("!mobile", "mobile"), shell.replace("<Button />", "<DesktopRecovery />"),
      shell.replace("<Loader />", "<TargetButton />"), shell + "export { Desktop };", shell.replace("<Button />", "<Loader />")]) {
      expect(scan(code), code).toContain("App.tsx outgoing");
    }
    expect(scan(shell.replace("<Loader />", "<Button />"))).toContain("App.tsx entry");
    for (const code of ['import(path)', 'const mode = "desktop-progress"', 'sessionStorage.getItem("agent-hub.desktopProgress.v1")']) {
      expect(scan(code), code).toContain("App.tsx entry");
    }
  });

  it("lets only the entry load areas and set their scope", () => {
    expect(check({ "src/web/next/index.tsx": 'const old = () => import("../components/SettingsList.tsx"); export const x = old;' })).toEqual(["next/index.tsx loader"]);
    expect(check({ "src/web/next/index.tsx": 'export const Desktop = () => <div data-look="old">a</div>;' })).toEqual(["next/index.tsx attribute"]);
    expect(check({ "src/web/next/index.tsx": 'export const Desktop = () => <button>a</button>;' })).toEqual(["next/index.tsx tag"]);
  });

  const outgoing = (dir: string, code: string, extra: Record<string, string> = {}) =>
    check({ [`src/web/${dir}/RowTest.tsx`]: code, "src/web/App.tsx": `import { RowTest } from "./${dir}/RowTest.tsx"; export const App = () => <RowTest />;`, ...extra });
  const named = 'import { TargetButton } from "../ui/button.tsx"; export const RowTest = () => <TargetButton />;';
  const barrel = (code: string) => ({ "src/web/barrel.ts": code });

  it.each<[string, string, Record<string, string>?]>([
    ["by name", named],
    ["under another name", 'import { TargetButton as Go } from "../ui/button.tsx"; export const RowTest = () => <Go />;'],
    ["as a value", 'import { TargetButton } from "../ui/button.tsx"; const parts = { go: TargetButton }; export const RowTest = () => <parts.go />;'],
    ["through a barrel", 'import { Go } from "../barrel.ts"; export const RowTest = () => <Go />;', barrel('export { TargetButton as Go } from "./ui/button.tsx";')],
    ["through a star", 'import { TargetButton } from "../barrel.ts"; export const RowTest = () => <TargetButton />;', barrel('export * from "./ui/button.tsx";')],
    ["from a namespace", 'import * as ui from "../ui/button.tsx"; export const RowTest = () => <ui.TargetButton>Go</ui.TargetButton>;'],
    ["from a namespace of a barrel", 'import * as ui from "../barrel.ts"; export const RowTest = () => <ui.TargetButton />;', barrel('export * from "./ui/button.tsx";')],
    ["from an exported namespace", 'import { ui } from "../barrel.ts"; export const RowTest = () => <ui.TargetButton />;', barrel('export * as ui from "./ui/button.tsx";')],
    ["from a namespace in a namespace", 'import * as all from "../barrel.ts"; export const RowTest = () => <all.ui.TargetButton />;', barrel('import * as ui from "./ui/button.tsx"; export { ui };')],
    ["taken out of a namespace", 'import * as ui from "../ui/button.tsx"; const { TargetButton: Go } = ui; export const RowTest = () => <Go />;'],
    ["from a renamed namespace", 'import * as ui from "../ui/button.tsx"; const other = ui; const Go = other["TargetButton"]; export const RowTest = () => <Go />;'],
    ["from a namespace that is handed on", 'import * as ui from "../ui/button.tsx"; export const RowTest = ({ name }) => { const Go = ui[name]; return <Go />; };'],
    ["on demand", 'export const RowTest = async () => { const { TargetButton } = await import("../ui/button.tsx"); return <TargetButton />; };'],
    ["on demand in a callback", 'import { lazy } from "react"; export const RowTest = lazy(() => import("../ui/button.tsx").then((ui) => ({ default: ui.TargetButton })));'],
    ["while it is pending", 'import { TargetTextarea } from "../ui/input.tsx"; export const RowTest = () => <TargetTextarea />;'],
  ])("keeps a target part out of mobile and shared code when it is taken %s", (_name, code, extra) => {
    for (const dir of ["mobile", "components"]) expect(outgoing(dir, code, extra), dir).toEqual([`${dir}/RowTest.tsx outgoing`]);
  });

  it("keeps a target part out of the app itself and of code between old files", () => {
    expect(check({ "src/web/App.tsx": 'import { TargetButton } from "./ui/button.tsx"; export const App = () => <TargetButton />;' })).toEqual(["App.tsx outgoing"]);
    expect(outgoing("components", 'import { Inner } from "../inner.tsx"; export const RowTest = () => <Inner />;', { "src/web/inner.tsx": named.replace("../ui", "./ui").replace("RowTest", "Inner") })).toEqual(["inner.tsx outgoing"]);
  });

  it.each<[string, string, Record<string, string>?]>([
    ["old parts", 'import { Button } from "../ui/button.tsx"; export const RowTest = () => <Button />;'],
    ["old parts beside target parts in a namespace", 'import * as ui from "../ui/button.tsx"; const { Button } = ui; export const RowTest = () => <ui.Button><Button /></ui.Button>;'],
    ["old parts on demand", 'import { lazy } from "react"; export const RowTest = lazy(() => import("../ui/button.tsx").then(({ Button }) => ({ default: Button })));'],
    ["old parts on demand by member", 'import { lazy } from "react"; export const RowTest = lazy(() => import("../ui/button.tsx").then((ui) => ({ default: ui.Button })));'],
    ["old parts of a star", 'import { Button } from "../barrel.ts"; export const RowTest = () => <Button />;', barrel('export * from "./ui/button.tsx";')],
    ["shared parts", 'import { Popover, PopoverTrigger } from "../ui/popover.tsx"; export const RowTest = () => <Popover><PopoverTrigger>a</PopoverTrigger></Popover>;'],
    ["types", 'import type { TargetButton } from "../ui/button.tsx"; import { type TargetIconButton } from "../ui/button.tsx"; type A = typeof TargetButton | typeof TargetIconButton | import("../ui/button.tsx").Props; export const RowTest = (props: A) => null;'],
    ["a namespace for its types", 'import * as ui from "../ui/button.tsx"; export const RowTest = (props: typeof ui.TargetButton) => null;'],
    ["a namespace without target parts", 'import * as data from "../data.ts"; export const RowTest = () => String(data);'],
  ])("lets mobile and shared code use %s", (_name, code, extra) => {
    for (const dir of ["mobile", "components"]) expect(outgoing(dir, code, extra), dir).toEqual([]);
  });

  it("stops an old or shared export of a part file that draws a target part", () => {
    const part = (code: string) => check({ "src/web/ui/popover.tsx": `import { TargetButton } from "./button.tsx"; ${code}` }, { ...owners, popover: { target: ["TargetPopoverContent"], shared: ["Popover"], legacy: ["PopoverContent"] } });
    expect(part("export const TargetPopoverContent = () => <TargetButton />; export const PopoverContent = () => <div />;")).toEqual([]);
    expect(part("export const PopoverContent = () => <TargetButton />;")).toEqual(["ui/popover.tsx outgoing"]);
    expect(part("export const Popover = () => <TargetButton />;")).toEqual(["ui/popover.tsx outgoing"]);
    expect(part("const Inner = () => <TargetButton />; export const PopoverContent = () => <Inner />;")).toEqual(["ui/popover.tsx outgoing"]);
    expect(part("export const TargetPopoverContent = () => <div />; export const PopoverContent = TargetPopoverContent;")).toEqual(["ui/popover.tsx outgoing"]);
    expect(part("const Inner = () => <div />; export { Inner as TargetPopoverContent }; export const PopoverContent = () => <Inner />;")).toEqual(["ui/popover.tsx outgoing"]);
    expect(part("export { TargetButton as PopoverContent };")).toEqual(["ui/popover.tsx outgoing"]);
    expect(check({ "src/web/ui/icons.ts": 'export { Plus } from "./target-icons.ts";' })).toEqual(["ui/icons.ts outgoing"]);
  });

  it("keeps the target look out of old code", () => {
    expect(check({ "src/web/old.tsx": 'export const Old = () => <p className="flex t-button">a</p>;' })).toEqual(["old.tsx look"]);
    expect(check({ "src/web/styles.css": ".old { color: var(--t-ink); }" })).toEqual(["styles.css look"]);
    expect(check({ "src/web/styles.css": ".old { color: var(--ink); }", "src/web/ui/target.css": ":root { --t-ink: red; }" })).toEqual([]);
  });

  it("stops production code that loads fixtures or tests", () => {
    expect(check({ "src/web/old.tsx": 'import { sample } from "./work-fixture.tsx"; export const x = sample;' })).toEqual(["old.tsx test-code"]);
  });

  it("stops a target part that brings an old look with it", () => {
    const part = (code: string) => check({ "src/web/ui/loader.tsx": code, "src/web/card.tsx": "export const Card = () => <div />;" });
    expect(part('import { Button } from "./button.tsx"; export const Loader = () => <Button />;')).toEqual(["ui/loader.tsx part"]);
    expect(part('import { Plus } from "./icons.ts"; const draw = () => <Plus />; export const Loader = () => draw();')).toEqual(["ui/loader.tsx part"]);
    expect(part('import { Card } from "../card.tsx"; export const Loader = () => <Card />;').length).toBe(1);
    expect(part('import { TargetButton } from "./button.tsx"; const Shape = () => <svg />; export const Loader = () => <TargetButton><Shape /></TargetButton>;')).toEqual([]);
  });

  it("exercises every rule", () => {
    const source = readFileSync("test/ui-view-guard.test.ts", "utf8");
    expect(VIEW_RULES.filter((rule) => !new RegExp(`["' ]${rule}["']`).test(source))).toEqual([]);
  });
});
