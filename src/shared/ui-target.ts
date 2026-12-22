import type { UiRuleId } from "./ui-rules.ts";

// The look for new parts and for screens as they move; ui-tokens.ts and ui-rules.ts describe the screens that have not moved.
const rem = (px: number): number => px / 16;

// hairline sits between rows, rim outlines controls and cards, and edge marks a field in use, a switch that is off and an open step.
const LIGHT = {
  ink: "#171717",
  soft: "#696969",
  disabled: "#8c8c8c",
  base: "#ffffff",
  side: "#f6f6f6",
  own: "#f3f3f3",
  hover: "#f0f0f0",
  selected: "#e8e8e8",
  selectedRow: "#ffffff",
  press: "#dedede",
  hairline: "#ebebeb",
  rim: "#e0e0e0",
  edge: "#c2c2c2",
  working: "#9a9a9a",
  needsYou: "#2468d4",
  onNeedsYou: "#ffffff",
  action: "#2468d4",
  actionHover: "#1c59bb",
  onAction: "#ffffff",
} as const;

export type TargetColor = keyof typeof LIGHT;

const DARK = {
  ink: "#ededed",
  soft: "#a8a8a8",
  disabled: "#848484",
  base: "#1f1f1f",
  side: "#141414",
  own: "#2a2a2a",
  hover: "#2a2a2a",
  selected: "#313131",
  selectedRow: "#2a2a2a",
  press: "#3a3a3a",
  hairline: "#2e2e2e",
  rim: "#3d3d3d",
  edge: "#5e5e5e",
  working: "#767676",
  needsYou: "#7ba5f7",
  onNeedsYou: "#171717",
  action: "#2468d4",
  actionHover: "#1c59bb",
  onAction: "#ffffff",
} as const satisfies Record<TargetColor, string>;

export const UI_TARGET = {
  // paragraph is for windows, strips, questions and typing; message is for conversations and documents.
  typeRem: {
    text: { size: rem(15), line: rem(22), weight: 400 },
    paragraph: { size: rem(15), line: rem(24), weight: 400 },
    message: { size: rem(15), line: rem(26), weight: 400 },
    filledButton: { size: rem(15), line: rem(22), weight: 500 },
    title: { size: rem(15), line: rem(22), weight: 600 },
    code: { size: rem(14), line: rem(22), weight: 400 },
    badge: { size: rem(13), line: rem(20), weight: 600 },
  },
  colors: { light: LIGHT, dark: DARK },
  shadows: {
    light: {
      selectedRow: "0 1px 2px rgb(0 0 0 / 0.06), 0 2px 8px rgb(0 0 0 / 0.08)",
      messageBox: "0 4px 20px rgb(0 0 0 / 0.05)",
      floating: "0 0 0 1px rgb(0 0 0 / 0.05), 0 16px 48px rgb(0 0 0 / 0.16)",
      scrim: "rgb(0 0 0 / 0.28)",
    },
    dark: {
      selectedRow: "0 1px 2px rgb(0 0 0 / 0.3), 0 2px 8px rgb(0 0 0 / 0.24)",
      messageBox: "0 4px 20px rgb(0 0 0 / 0.05)",
      floating: "0 0 0 1px rgb(255 255 255 / 0.08), 0 16px 48px rgb(0 0 0 / 0.5)",
      scrim: "rgb(0 0 0 / 0.5)",
    },
  },
  icon: { gridRem: rem(16), strokePx: 1.5 },
  rhythmRem: {
    row: { height: rem(36), padX: rem(12), gap: rem(10) },
    groupTitle: { height: rem(32), above: rem(14) },
    settingsRow: { minHeight: rem(56), padX: rem(12), groupGap: rem(24) },
    answerRow: { minHeight: rem(44), padX: rem(12), gap: rem(14) },
    commandRow: { height: rem(40), padX: rem(20), gap: rem(12) },
    checklistRow: { minHeight: rem(28), gap: rem(10) },
    phoneRow: { height: rem(48) },
    button: { height: rem(36), padX: rem(18), gap: rem(8) },
    smallButton: { height: rem(32), padX: rem(14) },
    iconButton: { size: rem(32), tiny: rem(24) },
    field: { height: rem(36), padX: rem(14), gap: rem(8) },
    chip: { height: rem(36), padX: rem(14), gap: rem(8) },
    switch: { width: rem(44), height: rem(26) },
    header: { height: rem(56), padEnd: rem(12) },
    strip: { minHeight: rem(56), padStart: rem(20), padEnd: rem(12), gap: rem(8) },
    toast: { minHeight: rem(44), padStart: rem(20), padEnd: rem(8), gap: rem(8) },
    messageBox: { padTop: rem(16), padStart: rem(20), padEnd: rem(12), gap: rem(10) },
    conversation: { maxWidth: rem(680), gap: rem(20) },
    menu: { padY: rem(8), rowPadX: rem(16) },
    confirm: { width: rem(400), pad: rem(24), gap: rem(24) },
    form: { width: rem(560), padX: rem(24), rowHeight: rem(52), label: rem(88) },
    settings: { width: rem(920), height: rem(660), nav: rem(224) },
    columns: { left: rem(248), right: rem(368) },
  },
  radiiPx: {
    pill: 9999,
    settings: 28,
    messageBox: 26,
    window: 24,
    card: 22,
    ownMessage: 20,
    menu: 18,
    file: 16,
    answer: 14,
    attachment: 12,
  },
  motionMs: { working: 2400, loading: 750, turn: 160, tint: 120 },
} as const;

export const UI_PARTS = {
  icon: "src/web/ui/icons.ts",
  // The icons of the target look, with the names of icons.ts. It becomes icon with the last screen that moves.
  targetIcon: "src/web/ui/target-icons.ts",
  vendorMark: "src/web/ui/vendor-marks.tsx",
  status: "src/web/ui/status-glyphs.tsx",
  loader: "src/web/ui/loader.tsx",
  button: "src/web/ui/button.tsx",
  switch: "src/web/ui/switch.tsx",
  field: "src/web/ui/input.tsx",
  select: "src/web/ui/select.tsx",
  chip: "src/web/ui/chip.tsx",
  badge: "src/web/ui/badge.tsx",
  tabs: "src/web/ui/tabs.tsx",
  collapsible: "src/web/ui/collapsible.tsx",
  resizable: "src/web/ui/resizable.tsx",
  popover: "src/web/ui/popover.tsx",
  menu: "src/web/ui/menu.tsx",
  panel: "src/web/ui/panel.tsx",
  dialog: "src/web/ui/dialog.tsx",
  confirm: "src/web/ui/confirm.tsx",
  form: "src/web/ui/form-dialog.tsx",
  drawer: "src/web/ui/drawer.tsx",
  row: "src/web/ui/row.tsx",
  strip: "src/web/ui/strip.tsx",
  toast: "src/web/ui/toast.tsx",
  question: "src/web/ui/question.tsx",
  empty: "src/web/ui/empty.tsx",
  settingsRow: "src/web/components/SettingsList.tsx",
  modelPicker: "src/web/components/ModelPicker.tsx",
  messageBox: "src/web/components/Composer.tsx",
  codeBlock: "src/web/components/CodeBlock.tsx",
  taskGraph: "src/web/components/GraphCanvas.tsx",
} as const;

// Parts that several screens still draw for themselves. The change that builds one moves it to UI_PARTS.
export const UI_PARTS_TO_BUILD: Readonly<Record<string, string>> = {};

export const TARGET_ERROR_PLACES = [
  { about: "The conversation or a message", place: "On the top edge of the message box" },
  { about: "A panel or a Settings page", place: "Under its header" },
  { about: "A window that creates something", place: "Under its title, without a second cross" },
  { about: "A confirmation", place: "In its paragraph" },
  { about: "One field", place: "An ink line around the field and one line of text below it" },
  { about: "A small action elsewhere", place: "A toast under the header" },
  { about: "A conversation you cannot write in", place: "In place of the message box" },
  { about: "A view that could not load", place: "In the center of the view, with Try again" },
] as const;

export interface TargetRule {
  readonly id: `target:${string}`;
  readonly rule: string;
  readonly never: readonly string[];
  /** Current rules to delete with the last screen that still needs them. */
  readonly retires: readonly UiRuleId[];
}

export const TARGET_RULES = [
  {
    id: "target:one-file-per-part",
    rule: "Every part has one file, listed in UI_PARTS. A screen places parts and sets the space between them. It never draws a control, an icon or an error of its own, and never sets a color, a text size, a weight, a corner or a shadow. When a part is missing, build it before a screen uses it. When two screens need different versions, give the part a variant.",
    never: ["A bare button, field or svg in a screen", "A second component for a part that exists", "A value that only one screen uses"],
    retires: [],
  },
  {
    id: "target:move-whole-screens",
    rule: "A screen moves to this look in one change, which also deletes the tokens, rules and styles that only this screen used. Until then, a fix keeps the current look of the screen. The style is settled: change this file before you change the look.",
    never: ["Both looks on one screen"],
    retires: [],
  },
  {
    id: "target:one-text-size",
    rule: "Text has one size in the two fonts of FONT_STACKS. Only code and the number in a badge are smaller, and nothing is larger. The weight is 400, with 500 in a filled button and 600 for the name of a window, a panel or a popover group and for a row that needs you. Position and space show what matters, not size. Texts on one line share one size and one weight.",
    never: ["Small text", "A large heading", "Two sizes or weights on one line"],
    retires: ["ui:semantic-type-roles"],
  },
  {
    id: "target:one-kind-of-text-per-block",
    rule: "A block holds one kind of text. Say two things in one sentence, or put the second behind a click. Gray text is only for a value at the end of a row, a placeholder, a group title and what is already over.",
    never: ["Gray text under or right beside a bold line", "A caption that explains a control"],
    retires: [],
  },
  {
    id: "target:color-has-one-meaning",
    rule: "Blue marks three things: the one main action in view, a switch that is on, and what needs you. Actions that stop, delete, end or archive are filled with ink. Words say what went wrong, so there is no red, yellow or green. Vendor marks keep their own colors.",
    never: ["Red or yellow text, icons, lines or fills", "Two blue buttons in one view", "A color that changes with usage"],
    retires: ["ui:neutral-surfaces", "ui:destructive-actions", "ui:primary-actions"],
  },
  {
    id: "target:no-gray-boxes",
    rule: "Cards, groups, fields, chips and buttons have no fill. Space separates them, and one hairline where space is not enough. A gray fill is only for your own message, hover, selection, the left column, the Settings navigation, the track of a progress bar and a Send button with nothing to send. A selected row in the left column has the color and shadow of selectedRow, and other selections have the selected fill with ink text.",
    never: ["A gray card, group or field", "A gray button, even a disabled one"],
    retires: ["ui:pill-circle-shapeless"],
  },
  {
    id: "target:one-icon-set",
    rule: "Icons are one set, drawn on a 16px grid with a 1.5px line at every size, round caps and round joins, in one color. One meaning has one icon on every screen. An icon names a thing or an action. Errors and notices have no icon.",
    never: ["An icon that changes color with a state", "A pattern or a decoration"],
    retires: [],
  },
  {
    id: "target:few-states",
    rule: "Three dots show a state: they move while work runs, stand in a blue row when you are needed and in a gray row when something else is. An ink exclamation mark shows an error. A checklist step has an empty ring or an ink disc with a check. The left column marks only projects that are working, need you or failed. A Worker is working, waiting or failed. The task graph has solid dots on one rim line: ink for done, the working gray for running, blue for what needs you, ink with an exclamation mark for an error and rim for not started. Only the marks for working and loading move, and they stand still with reduced motion.",
    never: ["A new state", "A mark on an idle project", "A see-through dot or line", "A warning about usage"],
    retires: ["ui:single-source-work-status"],
  },
  {
    id: "target:shared-rhythm",
    rule: "Heights, gaps and widths come from UI_TARGET.rhythmRem and corners from UI_TARGET.radiiPx. An inner corner is smaller than the outer one. A row says one thing. When a view feels tight, remove words or add space.",
    never: ["A height or a gap for one screen", "Rows pressed together"],
    retires: ["ui:unified-control-and-icon-scale"],
  },
  {
    id: "target:buttons",
    rule: "A button is a pill: blue for the main action, ink to stop or delete, a hairline for the rest, or an icon alone. A button that cannot be pressed has a hairline and lighter text. A busy button shows the loader in place of its label and keeps its width. A row that opens something is pressed as a whole and has no button.",
    never: ["A square button", "A label that changes while the button is busy"],
    retires: [],
  },
  {
    id: "target:rows",
    rule: "A row starts with a slot for a state or an icon, which stays empty when there is none so that names line up. The name follows, then at most one thing at the end. A long name ends with an ellipsis, and buttons that show on hover never move it. Only files, code, pictures, graphs and Router questions sit in a card, which has the background of the page and one hairline. The left column has no search, and a command list shows only names.",
    never: ["Two lines of text in one row", "A card around a list"],
    retires: [],
  },
  {
    id: "target:settings-rows",
    rule: "A settings or profile row has its name on the left and one control at the end: a value, a switch, an icon button or a menu. A row that opens a page is pressed as a whole. A question about a row takes the place of that row.",
    never: ["An explanation under a row", "A box around a group"],
    retires: [],
  },
  {
    id: "target:one-message-box",
    rule: "One message box serves projects, Workers, Router and side chats. It has add files at the start, and the model and Send at the end. Send is a gray circle with nothing to send, blue with something to send and an ink square while work runs. Files sit above the text. Errors and questions sit on the top edge. A new model applies on Save.",
    never: ["A second kind of message box", "A model picker of its own on one screen"],
    retires: [],
  },
  {
    id: "target:errors",
    rule: "An error is one sentence that says what happened, with at most one hairline button and a cross. TARGET_ERROR_PLACES says where it sits. Only one shows at a time. Begin with Couldn’t for what failed, Can’t for what is not possible now, and Not sent or Not saved for what stayed here. The raw message stays behind the line that says the work stopped, with a copy button. Reconnecting is not an error.",
    never: ["Something went wrong", "An error code in the sentence", "An icon, a fill, a blue button or gray text in an error"],
    retires: [],
  },
  {
    id: "target:questions",
    rule: "A question sits on the top edge of the message box: one sentence, one row for each answer and a cross. You can type an answer instead. The answer you choose becomes your own message. A permission is one sentence with Deny and Allow, and has no cross.",
    never: ["A card in the conversation that waits for an answer", "A sentence that explains the question"],
    retires: [],
  },
  {
    id: "target:windows",
    rule: "A confirmation is one short paragraph in one kind of text, then the way out and the exact verb. It has no title. When the action fails, the paragraph says so and the verb becomes Try again. A window that creates something has its name at the top, one line for each field with the label on the left, then a row of chips and Create.",
    never: ["A title over gray text", "A red button", "OK, Yes or Skip as a label", "Help text"],
    retires: [],
  },
  {
    id: "target:empty-and-loading",
    rule: "An empty view is one small icon and a few words. The first screen and a new project show only the message box. While something loads, the loader moves and there are no words. A view that could not load says so in its center with Try again.",
    never: ["The word Loading", "A welcome text", "A shimmer over words"],
    retires: [],
  },
  {
    id: "target:phone",
    rule: "The phone uses the same text size. A window rises from the bottom and its main button takes the full width. A button that does not fit after a sentence moves to the next line.",
    never: ["Smaller text to make a line fit"],
    retires: [],
  },
  {
    id: "target:every-case",
    rule: "Look at how leading apps solve the same case, then build it from our parts. A part is done when it covers rest, hover, press, selection, disabled, busy, error, long text, dark and phone. A view also covers empty, loading and could not load.",
    never: ["A part that covers only the good case"],
    retires: [],
  },
] as const satisfies readonly TargetRule[];
