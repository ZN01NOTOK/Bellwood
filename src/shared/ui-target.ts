import type { UiRuleId } from "./ui-rules.ts";

// The look for new parts and for screens as they move; ui-tokens.ts and ui-rules.ts describe the screens that have not moved.
const rem = (px: number): number => px / 16;

// ink is for names and what asks, body for text that is read, and soft for what explains.
// base is the columns, side the left column with sideEdge as its faint line, and raised everything that lies on top of a column.
// hairline sits between rows, rim outlines controls and cards, and edge marks a field in use, a switch that is off and an open step.
const LIGHT = {
  tabBar: "#ebebeb", tabHover: "#dedede", tabLine: "#cbcbcb",
  lightbox: "#0c0c0c",
  uploadShimmer: "rgb(224 224 224 / 0.55)",
  ink: "#171717",
  body: "#282828",
  link: "#1852ac",
  soft: "#505050",
  softSelected: "#4c4c4c",
  softPress: "#464646",
  button: "#1852ac",
  buttonHover: "#12499f",
  badge: "#1852ac",
  disabled: "#8c8c8c",
  base: "#ffffff",
  side: "#f6f6f6",
  sideEdge: "#ffffff",
  raised: "#ffffff",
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
  fileBlue: "#3562d6",
  fileViolet: "#7550ce",
  fileRose: "#c43e59",
  fileOrange: "#b95123",
  fileGold: "#a16909",
  fileGreen: "#128054",
  fileTeal: "#087d84",
  fileSky: "#1373ac",
  filePink: "#a93f91",
  fileSlate: "#596b84",
} as const;

export type TargetColor = keyof typeof LIGHT;

const DARK = {
  tabBar: "#0f0f0f", tabHover: "#2a2a2a", tabLine: "#3d3d3d",
  lightbox: "#0c0c0c",
  uploadShimmer: "rgb(224 224 224 / 0.55)",
  ink: "#efefef",
  body: "#e4e4e4",
  link: "#91b8ff",
  soft: "#c2c2c2",
  softSelected: "#cbcbcb",
  softPress: "#d8d8d8",
  button: "#1852ac",
  buttonHover: "#12499f",
  badge: "#7ba5f7",
  disabled: "#909090",
  base: "#191919",
  side: "#202020",
  sideEdge: "#2c2c2c",
  raised: "#2a2a2a",
  own: "#323232",
  hover: "#333333",
  selected: "#3a3a3a",
  selectedRow: "#3a3a3a",
  press: "#424242",
  hairline: "#363636",
  rim: "#464646",
  edge: "#666666",
  working: "#808080",
  needsYou: "#7ba5f7",
  onNeedsYou: "#171717",
  action: "#2468d4",
  actionHover: "#1c59bb",
  onAction: "#ffffff",
  fileBlue: "#85b6ff",
  fileViolet: "#bba2ff",
  fileRose: "#ff8b99",
  fileOrange: "#ff9e70",
  fileGold: "#f5bf5e",
  fileGreen: "#69d69f",
  fileTeal: "#54d4d3",
  fileSky: "#6fcaff",
  filePink: "#f394d9",
  fileSlate: "#a7b8ce",
} as const satisfies Record<TargetColor, string>;

// A picture fills the window on the same black in both themes, so its controls keep their own grays over DARK.
const PICTURE = {
  soft: "#b5b5b5",
  disabled: "#848484",
  base: "#1f1f1f",
  side: "#141414",
  own: "#2a2a2a",
  hover: "#2a2a2a",
  selected: "#313131",
  selectedRow: "#313131",
  press: "#3a3a3a",
  hairline: "#2e2e2e",
  rim: "#3d3d3d",
  edge: "#5e5e5e",
  working: "#767676",
  raised: "#1f1f1f",
} as const satisfies Partial<Record<TargetColor, string>>;

export const UI_TARGET = {
  // Weights are only 500 and 600. PingFang SC has nothing between them and would draw it as the next one.
  typeRem: {
    title: { size: rem(15), line: rem(22), weight: 600 },
    text: { size: rem(13), line: rem(20), weight: 500 },
    textStrong: { size: rem(13), line: rem(20), weight: 600 },
    note: { size: rem(12), line: rem(18), weight: 500 },
    smallTitle: { size: rem(11), line: rem(16), weight: 500 },
    message: { size: rem(14), line: rem(21), weight: 500 },
    messageStrong: { size: rem(14), line: rem(21), weight: 600 },
    code: { size: rem(13), line: rem(20), weight: 500 },
    badge: { size: rem(11), line: rem(18), weight: 600 },
  },
  colors: { light: LIGHT, dark: DARK },
  pictureColors: PICTURE,
  shadows: {
    light: {
      file: "0 1px 2px rgb(0 0 0 / 0.04), 0 3px 8px rgb(0 0 0 / 0.035)",
      selectedRow: "0 1px 2px rgb(0 0 0 / 0.06), 0 2px 8px rgb(0 0 0 / 0.08)",
      messageBox: "0 4px 20px rgb(0 0 0 / 0.05)",
      floating: "0 0 0 1px rgb(0 0 0 / 0.05), 0 16px 48px rgb(0 0 0 / 0.16)",
      scrim: "rgb(0 0 0 / 0.28)",
    },
    dark: {
      file: "0 1px 2px rgb(0 0 0 / 0.22), 0 3px 8px rgb(0 0 0 / 0.15)",
      selectedRow: "0 1px 2px rgb(0 0 0 / 0.3), 0 2px 8px rgb(0 0 0 / 0.24)",
      messageBox: "0 4px 20px rgb(0 0 0 / 0.05)",
      floating: "0 0 0 1px rgb(255 255 255 / 0.08), 0 16px 48px rgb(0 0 0 / 0.5)",
      scrim: "rgb(0 0 0 / 0.5)",
    },
  },
  // thinPx is the line of Copy under a reply and in the head of code. smallRem is Copy under a reply, which leaves some of its grid free and so shows 12px.
  icon: { gridRem: rem(16), strokePx: 1.5, thinPx: 1.25, smallRem: rem(13.75) },
  touchActionSpacePx: 52,
  rhythmRem: {
    // between is the slit that keeps the fills of two neighbors apart. It is part of height, so lists keep their pitch.
    row: { height: rem(32), padX: rem(12), gap: rem(10), between: rem(2) },
    groupTitle: { height: rem(28), above: rem(12), projectAbove: rem(8), fill: rem(24) },
    settingsRow: { minHeight: rem(48), padX: rem(12), groupGap: rem(24) },
    answerRow: { minHeight: rem(40), padX: rem(12), gap: rem(14) },
    checklistRow: { minHeight: rem(28), gap: rem(10) },
    phoneRow: { height: rem(48) },
    button: { height: rem(32), padX: rem(16), gap: rem(8) },
    smallButton: { height: rem(28), padX: rem(12) },
    iconButton: { size: rem(32), tiny: rem(24), row: rem(28), large: rem(36) },
    field: { height: rem(32), padX: rem(14), gap: rem(8) },
    chip: { height: rem(32), padX: rem(14), gap: rem(8) },
    switch: { width: rem(44), height: rem(26) },
    // under is the space below the name that the content scrolls into. It ends where the buttons of the header do.
    header: { height: rem(56), padEnd: rem(12), under: rem(12) },
    tab: { height: rem(34), curve: rem(8) },
    strip: { minHeight: rem(56), padStart: rem(20), padEnd: rem(12), gap: rem(8) },
    toast: { minHeight: rem(44), padStart: rem(20), padEnd: rem(8), gap: rem(8) },
    messageBox: { padTop: rem(16), padStart: rem(20), padEnd: rem(12), gap: rem(10) },
    conversation: { maxWidth: rem(680), gap: rem(20) },
    menu: { pad: rem(6), rowHeight: rem(28), rowPadX: rem(10), rowGap: rem(8) },
    meter: { bar: rem(4), pad: rem(14), gap: rem(10), groupGap: rem(14) },
    scroll: { fade: rem(14) },
    confirm: { width: rem(400), pad: rem(24), gap: rem(24) },
    form: { width: rem(560), padX: rem(24), rowHeight: rem(48), label: rem(88) },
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
    menu: 14,
    menuRow: 8,
    tab: 10,
    code: 18,
    file: 16,
    settingsRow: 16,
    answer: 14,
    attachment: 12,
    stop: 3,
  },
  motionMs: { working: 2400, loading: 1000, settle: 440, turn: 160, tint: 120, wait: 300 },
} as const;

export const LEGACY_UI_PARTS = {
  icon: "src/web/ui/icons.ts",
  taskGraph: "src/web/components/GraphCanvas.tsx",
} as const;

export const UI_PARTS = {
  area: "src/web/ui/area.tsx",
  icon: "src/web/ui/target-icons.ts",
  fileMark: "src/web/ui/file-mark.tsx",
  truncatedText: "src/web/ui/truncated-text.tsx",
  vendorMark: "src/web/ui/vendor-marks.tsx",
  status: "src/web/ui/status-glyphs.tsx",
  loader: "src/web/ui/loader.tsx",
  progress: "src/web/ui/progress.tsx",
  button: "src/web/ui/button.tsx",
  switch: "src/web/ui/switch.tsx",
  field: "src/web/ui/input.tsx",
  select: "src/web/ui/select.tsx",
  chip: "src/web/ui/chip.tsx",
  badge: "src/web/ui/badge.tsx",
  tabs: "src/web/ui/tabs.tsx",
  tabLayout: "src/web/ui/tab-layout.ts",
  groupFlight: "src/web/ui/group-flight.ts",
  row: "src/web/ui/row.tsx",
  collapsible: "src/web/ui/collapsible.tsx",
  panes: "src/web/ui/panes.tsx",
  scrollArea: "src/web/ui/scroll-area.ts",
  popover: "src/web/ui/popover.tsx",
  menu: "src/web/ui/menu.tsx",
  panel: "src/web/ui/panel.tsx",
  dialog: "src/web/ui/dialog.tsx",
  confirm: "src/web/ui/confirm.tsx",
  form: "src/web/ui/form-dialog.tsx",
  drawer: "src/web/ui/drawer.tsx",
  strip: "src/web/ui/strip.tsx",
  toast: "src/web/ui/toast.tsx",
  question: "src/web/ui/question.tsx",
  empty: "src/web/ui/empty.tsx",
  fileContent: "src/web/ui/file-content.tsx",
  prose: "src/web/ui/prose.tsx",
  image: "src/web/ui/image.tsx",
  lightbox: "src/web/ui/lightbox.tsx",
  chart: "src/web/ui/chart.tsx",
  terminal: "src/web/ui/terminal.tsx",
  qrImage: "src/web/ui/qr-image.tsx",
  settingsRow: "src/web/components/SettingsList.tsx",
  messageBox: "src/web/components/Composer.tsx",
  codeBlock: "src/web/components/CodeBlock.tsx",
  formula: "src/web/ui/formula.tsx",
  modelPicker: "src/web/components/ModelPicker.tsx",
} as const;

// Parts that several screens still draw for themselves. The change that builds one moves it to UI_PARTS.
export const UI_PARTS_TO_BUILD = {} as const;

type PartExports = Partial<Record<"target" | "shared" | "legacy" | "pending", readonly string[]>>;

export const UI_PART_EXPORTS: Record<keyof typeof UI_PARTS | keyof typeof UI_PARTS_TO_BUILD, PartExports> = {
  area: { target: ["AreaRoot", "useAreaMark"] },
  fileMark: { target: ["FileMark"] },
  icon: {
    target: [
      "Archive", "ArrowLeft", "ArrowUp", "Bell", "Blocks", "Bot", "Cable", "CalendarClock", "ChartNetwork",
      "Check", "ChevronDown", "ChevronLeft", "ChevronRight", "ChevronUp", "CircleAlert", "CircleX", "Clock", "Code",
      "Copy", "Download", "Eraser", "ExternalLink", "Eye", "EyeOff", "FileText", "Folder", "FolderMinus",
      "FolderPlus", "FolderSearch", "GitPullRequest", "HardDrive", "Hash", "History", "Hourglass", "ImageOff", "Info",
      "Maximize2", "MessageSquare", "Minus", "Monitor", "MoreHorizontal", "PanelLeftOpen", "PanelRight", "Pencil", "Pin",
      "PinFilled", "Play", "Plus", "QrCode", "RefreshCw", "Search", "Settings", "Shield", "SlidersHorizontal",
      "Smartphone", "Square", "Tablet", "Terminal", "Trash2", "User", "UserPen", "Video", "WifiOff",
      "WorkGroupIcon", "X",
    ],
  },
  truncatedText: { target: ["TruncatedText"] },
  vendorMark: { shared: ["VendorMark"], legacy: ["VENDOR_MARK_URLS"] },
  status: { target: ["StateMark"], legacy: ["WORK_STATUS_GLYPHS", "useStatusWordShown", "WorkStatusGlyph", "BusyIcon"] },
  loader: { target: ["Loader"] },
  progress: { target: ["TargetProgress", "MeterList", "MeterGroup", "MeterRow"] },
  button: { target: ["TargetButton", "TargetIconButton"], legacy: ["buttonVariants", "Button"] },
  switch: { target: ["TargetSwitch"], legacy: ["Switch"] },
  field: { target: ["TargetField", "TargetInput", "TargetTextarea"], legacy: ["Input", "Textarea"] },
  select: {
    target: ["TargetSelect"],
    legacy: ["Select", "SelectValue", "SelectTrigger", "SelectScrollUpButton", "SelectScrollDownButton", "SelectContent", "SelectSeparator", "SelectItem"],
  },
  chip: { target: ["Chip"] },
  badge: { target: ["Badge"] },
  tabs: { target: ["TargetTabs"], legacy: ["Tabs", "TabsList", "TabsContent", "TabsTrigger"] },
  tabLayout: { target: ["labels", "motion", "useSlots"], legacy: [] },
  groupFlight: { target: ["capture"], legacy: [] },
  row: { target: ["Row", "FailedRow", "GroupTitle", "TargetFileCard", "QuietLine", "ActivityRegion", "StepLines", "ChecklistRow"] },
  collapsible: { target: ["TargetCollapsible"], shared: ["Collapsible", "CollapsibleTrigger", "CollapsibleContent"] },
  panes: { target: ["TargetPaneGroup", "TargetPane", "TargetPaneHandle"], shared: ["PaneGroupContext", "usePaneGroup", "usePane", "computePaneLayout"] },
  scrollArea: { target: ["useScrollArea"] },
  popover: { target: ["TargetPopoverContent", "TargetFloatHeading", "TargetFloatRow"], shared: ["Popover", "PopoverTrigger"], legacy: ["PopoverContent"] },
  menu: { target: ["Menu", "MenuFacts", "MenuPress", "MenuItem", "MenuDownload", "MenuChoice", "MenuLine", "MenuBranches", "MenuBranch", "commandListProps", "moveCommand", "CommandList"] },
  panel: { target: ["TargetPanel", "PanelNotice"], legacy: ["PanelHeader", "PanelBody", "PanelSection", "PanelSectionHeader", "PanelRow", "PanelState"] },
  dialog: { target: ["TargetWindow"], legacy: ["Dialog", "ZOOM_DIALOG", "DialogClose", "DialogContent", "DialogBody", "DialogForm", "DialogFooter"] },
  confirm: { target: ["Confirm"] },
  form: { target: ["FormDialog", "FormLine", "FormSwitch"] },
  drawer: { pending: ["TargetDrawer"], legacy: ["Drawer", "DrawerTrigger", "DrawerClose", "DrawerTitle", "DrawerContent"] },
  strip: { target: ["Strip", "PageTurner", "PermissionStrip", "PermissionButtons"] },
  toast: { target: ["ToastPlace", "Toast", "HeaderNotice"] },
  question: { target: ["Question", "PermissionCard"] },
  empty: { target: ["Empty", "LoadFailed", "Unread", "EndBar"] },
  fileContent: { target: ["TargetCsv", "TargetInlineFile"] },
  prose: { target: ["TargetProse", "TargetReply", "TargetReplyFoot", "TargetOwnMessage"] },
  image: { target: ["TargetImage"] },
  lightbox: { target: ["TargetLightbox"] },
  chart: { target: ["TargetChart"] },
  terminal: { target: ["TargetTerminal"] },
  qrImage: { target: ["TargetQrImage"] },
  settingsRow: {
    target: ["TargetSettingsRow"],
    legacy: ["INFO_ROW", "SettingsGroup", "CollapsibleGroup", "SettingsRow", "InfoAction", "ReadonlyValue", "RowError"],
  },
  messageBox: { target: ["TargetMessageBox", "TargetSendButton", "TargetModelButton"], legacy: ["Composer", "DraftComposer"] },
  codeBlock: {
    target: ["TargetCodeBlock", "TargetCommandLine"],
    shared: ["languageOf", "codeSource"],
    legacy: ["BarButton", "CopyCodeButton", "codeElementOf", "CodeBody", "CodeView", "CodeBlock"],
  },
  formula: { target: ["MathText"], shared: ["MarkdownMath", "isMathReady", "loadMath"] },
  modelPicker: { target: ["ModelPicker"] },
};

/**
 * The only parts that count as the control of a settings row, as the approved Settings and Profile screens use them.
 * An opener shows one of the buttons. Any other part shows something or belongs to another place, whether it is registered or not.
 */
export const UI_ROW_CONTROLS = {
  button: ["TargetButton", "TargetIconButton"],
  choice: ["TargetSelect", "TargetSwitch"],
  opener: ["Menu", "ModelPicker", "Popover"],
} as const;

export const TARGET_ERROR_PLACES = [
  { about: "The conversation or a message", place: "On the top edge of the message box" },
  { about: "A panel or a Settings page", place: "Under its header" },
  { about: "A window that creates something", place: "Under its title, without a second cross" },
  { about: "A confirmation", place: "In its paragraph" },
  { about: "One field", place: "An ink line around the field and one line of text below it" },
  { about: "A small action elsewhere", place: "A toast under the header" },
  { about: "A conversation you cannot write in", place: "In place of the message box" },
  { about: "A view that could not load", place: "In the center of the view, with Try again" },
  { about: "A part of a list that could not load", place: "On a line of the list, with Try again right after the text" },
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
    id: "target:panel-tabs",
    rule: "On tabBar, connect the selected sheet to the panel. Keep Work fixed, distribute whole slots, separate inactive tabs with tabLine and use tabHover on hover. Slide the sheet and open or close slots over motionMs.turn. On touch screens, keep each tab bar action's 44px target inside the bar and separate from the actions below.",
    never: ["Two headings for one group", "Moving text on selection"],
    retires: [],
  },
  {
    id: "target:group-flight",
    rule: "Only a group in progress rises from its row to the selected tab over motionMs.settle. Reveal the new page below the row immediately. Skip motion for reduced motion.",
    never: ["Scaling text", "Blocking input during flight"],
    retires: [],
  },
  {
    id: "target:one-file-per-part",
    rule: "Take only target and shared names in UI_PART_EXPORTS from their UI_PARTS file. Pending and legacy names are unavailable. A screen places parts and sets the space between them. It never draws a control, an icon or an error of its own, and never sets a color, a text size, a weight, a corner or a shadow. Use the approved originals. Record gaps before building a missing part or variant.",
    never: ["A bare button, field or svg in a screen", "A second component for a part that exists", "A value that only one screen uses"],
    retires: [],
  },
  {
    id: "target:desktop-boundary",
    rule: "Every build uses the same desktop, including Settings. Desktop views use only registered target and shared exports in ui-target.ts. Keep mobile appearance and behavior intact. Retain legacy UI only for verified mobile and shared dependencies. Never mix presentations or increase UI debt. Check failure and retry for every action.",
    never: ["Both looks on one screen"],
    retires: [],
  },
  {
    id: "target:text-by-role",
    rule: "Text takes its size and weight from what it is, in the two fonts of FONT_STACKS. UI_TARGET.typeRem has one entry for each role. All text has the medium weight, and only titles, words that stand out and a count are semibold. title is the name of a panel or a window and the strongest text there is. text is everything in lists, columns, menus, fields, buttons, strips, Settings and Profile. textStrong is a row that needs you and the heading of a small window. note is a project group title or a value at the end of a row, one step smaller than the name. smallTitle is the line over a usage bar. message is a conversation, a question, a confirmation and the message box. messageStrong is a heading or bold words in a reply and the current step of a checklist. code and badge are for code and a count. Color tells what matters more. ink is for a title, a name, a button, a heading, a question and an error. body is a little softer, for text that is read: a reply, your own message, what you write in the message box, code and the text of a file. soft is for what explains. Keep desktop text at 7:1 or higher on its actual surface, including selection and press. Keep historical information readable even when its control is unavailable. A menu is never larger than the list that it opens over.",
    never: ["Regular weight", "A lighter weight for what explains a name", "A large name over small gray text", "A weight between 500 and 600", "A size or a weight for one screen"],
    retires: ["ui:semantic-type-roles"],
  },
  {
    id: "target:one-kind-of-text-per-block",
    rule: "A block holds one kind of text. Say two things in one sentence, or put the second behind a click. Gray text is only for a value at the end of a row, the time when a usage bar starts again, a placeholder, a group title in the left column and in Settings, a quotation, the headings of a table, a step of a checklist that is not the current one, a line of a list that opens nothing and what is already over.",
    never: ["Gray text under or right beside a bold line", "A caption that explains a control"],
    retires: [],
  },
  {
    id: "target:color-has-one-meaning",
    rule: "Use underlined blue text for clickable links in desktop prose. Blue also marks the one main action in view, a switch that is on, what needs you, and how much of a usage bar is used. Actions that stop, delete, end or archive are filled with ink. Describe errors in words without red, yellow or green. Vendor marks keep their own colors. File marks use color with shape to identify formats. Unavailable files keep their shape in disabled ink and their name in soft.",
    never: ["Red or yellow text, icons, lines or fills outside vendor and file marks", "Two filled blue buttons in one view", "A color that changes with usage"],
    retires: ["ui:neutral-surfaces", "ui:destructive-actions", "ui:primary-actions"],
  },
  {
    id: "target:no-gray-boxes",
    rule: "File cards use raised and the file shadow at rest and stay in place on hover and press. Other cards, groups, fields, chips and buttons have no fill. Space separates them, and one hairline where space is not enough. What lies on top of a column, such as the message box, a question, a chart, a menu, a window or a toast, has the color raised: white in light, and in dark one step above every column. In dark, hover, selected and press are lighter than raised. A gray fill is only for your own message, hover, selection, the panel tab bar, the left column, the Settings navigation, the track of a progress bar, a Send button with nothing to send and the frame of target:pictures. A selected row in the left column has the color and shadow of selectedRow, and other selections have the selected fill with ink text. Only a whole row of a list or a menu is filled under the pointer, and a button that has a hairline or an icon alone. Text that is pressed on its own, such as the name of a panel or a value with a chevron, only gets lighter in the dark or darker in the light, with its chevron. A group title is filled around its name and its chevron, not across the line.",
    never: ["A gray card outside file cards, a gray group or field", "A gray button, even a disabled one", "A pill under text that stands alone"],
    retires: ["ui:pill-circle-shapeless"],
  },
  {
    id: "target:one-icon-set",
    rule: "File cards use distinct colored silhouettes on the same grid. Other icons are one set, drawn on a 16px grid with a 1.5px line at every size, or icon.thinPx for project group icons, project pin buttons and Copy under a reply and in the head of code, round caps and round joins, in one color. They look equally large side by side, so a round or six-sided shape fills as much of the grid as a tall one. One meaning has one icon on every screen. An icon names a thing or an action. Errors and notices have no icon, except the frame of target:pictures.",
    never: ["An icon that changes color with a state except an unavailable file mark", "A pattern or a decoration"],
    retires: [],
  },
  {
    id: "target:few-states",
    rule: "Three dots show a state: they move while work runs, stand in a blue row when you are needed and in a gray row when something else is. An ink exclamation mark shows an error. Keep the supplied checklist order, completed steps first and remaining steps in creation order. A completed step has an ink disc with a check and every unfinished step has an empty ring. The current step has semibold ink words and a slightly stronger ring, and nothing in the list moves. Only a step that the data marks as in progress is current, and only while the work runs. Show pending question indicators only on the Router count, left column projects and Work questions. The left column marks only projects that are working, need you or failed. The row of a Worker, a step or a graph always has a mark. Work that is over shows the same mark wherever it is listed. For a Worker it is the result that Done has for it, except that a review that found problems ended normally. An exclamation mark means that it gave up or its run failed. An ink disc with a cross means that it was cancelled, skipped or ended without an answer. The same disc with a check means anything else. It never means that a review passed, which the report and the step of the graph say. An open Worker whose activity is not known, a step that has not started, and a Worker with no record of how it ended have the empty ring. A group with nobody at work has the icon of a group. A side chat that waits for nobody has no mark. Working dots move one at a time into the empty corner. Light passes over the words that say what runs now, such as Thinking. Of the states only that light and the marks for working and loading move, and they stand still with reduced motion.",
    never: ["A new state", "A mark on an idle project", "A see-through dot or line", "A warning about usage", "Light over words when nothing runs", "A guess at the current step"],
    retires: ["ui:single-source-work-status"],
  },
  {
    id: "target:shared-rhythm",
    rule: "Heights, gaps and widths come from UI_TARGET.rhythmRem and corners from UI_TARGET.radiiPx. An inner corner is smaller than the outer one. In a menu the filled row keeps menu.pad from the window on every side, the first and the last row too, and its corner shares the center of the window's corner. Two filled neighbors keep row.between apart, which is part of the height of a row. A row says one thing. When a view feels tight, remove words or add space.",
    never: ["A height or a gap for one screen", "Rows pressed together", "A fill that touches the edge of its window or the next fill"],
    retires: ["ui:unified-control-and-icon-scale"],
  },
  {
    id: "target:scrolling",
    rule: "Everything that scrolls takes useScrollArea. Its bar shows while it moves and goes away soon after, without a track. Content fades in two places only: at the top of a conversation with a project, a Worker, a side chat or Router, and at both ends of the project list in the left column. There it fades over scroll.fade if it continues past the edge and stays whole if it ends there. scroll.fade is shorter than a line of text, so no line is gray as a whole. Fades meet the surfaces above and below the content. Everything else that scrolls stays at full opacity up to its edges. Conversations scroll behind the rounded top of the message box and keep the last line above it. The body of a panel goes up into its header by header.under.",
    never: ["A scroll bar that stays", "A fade at any other edge that scrolls", "An empty band between the fade and what it meets", "Overflow that a screen sets for itself"],
    retires: [],
  },
  {
    id: "target:focus",
    rule: "The ring of the keyboard follows the shape of what has it: around a button, and inside a row or a field. It goes away as soon as the pointer is in use, text fields included.",
    never: ["A ring after a click", "A ring cut by the edge of its window"],
    retires: [],
  },
  {
    id: "target:buttons",
    rule: "A button is a pill: blue for the main action, ink to stop or delete, a hairline for the rest, or an icon alone. A button that cannot be pressed has a hairline and lighter text. A busy button shows the loader in place of its label and keeps its width. Press the whole row to open it only when it has no independent control. A line of words in a conversation that opens something, such as Thinking, Worked for or a step, gets ink text under the pointer and no fill. A button that floats over text has its own surface. The name of a panel may be a button without a hairline. It keeps its place and weight, and ends in a chevron when it opens a menu.",
    never: ["A square button", "A label that changes while the button is busy", "A fill under a line of words", "A control that moves text when it comes or goes"],
    retires: [],
  },
  {
    id: "target:rows",
    rule: "A row starts with a slot for a state or an icon, which stays empty when there is none so that names line up. The name follows. A row may end with one muted value and one control. A small Copy or Reset icon button acting on this row’s content may precede the control. In a table with visible column headings, each column may have one control. A long name ends with an ellipsis and shows whole under the pointer. A name that fits shows no tooltip. Buttons that show on hover never move the name. Only files, code, pictures, charts and Router questions sit in a card, which has the background of the page and one hairline. The left column has no search, and a command list shows only names.",
    never: ["Two lines of text in one row", "A card around a list"],
    retires: [],
  },
  {
    id: "target:settings-rows",
    rule: "A Settings or Profile row has its name on the left and may end with one muted value and one control. Copy and Reset act only on the row’s content. An installation can show a loader and progress before Cancel. Show CLI config sync status as a muted value beside the control. In Channels, each headed column has one control instead of the ordinary row ending. If the row opens a page, the name and any independent controls are separate actions. Without a separate control, the whole row opens the page. Computers shows This computer locally, Offline for a disconnected computer and no value for an online peer, followed by the menu. A question about a row, a field for its text and a code to compare take the place of the whole row, with one or two buttons at the end. The lines around it stay.",
    never: ["An explanation under a row", "A box around a group", "Pending counts in Computers", "Two menus without column headings", "A button inside a button"],
    retires: [],
  },
  {
    id: "target:one-message-box",
    rule: "One message box serves projects, Workers, Router and side chats. It has add files at the start, and the model and Send at the end. Send is a gray circle with nothing to send, blue with something to send and an ink square while work runs. Files sit above the text. While external files are over a writable conversation, outline the unchanged box in dashed ink and show Drop to add files beside Add in place of the model. Dropping stages files only. Each uploading picture shimmers inside its frame without a loader. Errors and questions share one place on the top edge. For a free place, take the latest failed user action, then the reason work stopped, a permission or the oldest question. Keep the current item until resolved, folded, answered or replaced by a new failed user action. The model picker has three rows, Provider, Model and Effort, each with its value and an arrow. A row opens its choices beside it, about eight at a time around the one in use. Cancel and Save show only once something changed, and a new model applies on Save.",
    never: ["A second kind of message box", "A model picker of its own on one screen"],
    retires: [],
  },
  {
    id: "target:errors",
    rule: "An error is one sentence that says what happened, with at most one hairline button and a cross. TARGET_ERROR_PLACES says where it sits. Only one shows at a time. Begin with Couldn’t for what failed, Can’t for what is not possible now, and Not sent or Not saved for what stayed here. The raw message stays behind the line that says the work stopped, with a copy button. Reconnecting is not an error. Apply the same press protection to strip actions and dismissal as to questions.",
    never: ["Something went wrong", "An error code in the sentence", "An icon, a fill, a blue button or gray text in an error"],
    retires: [],
  },
  {
    id: "target:questions",
    rule: "A question sits on the top edge of the message box: one sentence, one row for each answer and a cross. Extract a single question without options or Markdown markers. Prefer a recognized question, then the last line ending in a question mark, then the first line. Keep the surrounding conversation, pictures and files. While a question shows, what you write answers it: the words in the empty box and the name of Send say so, and Send back for a checkpoint. The arrows choose which question that is, and so does opening one from Work, a notification or Reply in Router. Words belong to the question they were begun for or last turned to in that way, and never to one that comes later. Once that question is gone they are a message. Pictures and files go with the words, or alone, and follow the same rules. Those begun before a question came, a command and the choice of a Worker model stay a message, and so does everything beside a permission or a step. The words stay in the box, locked, until the answer has arrived. Only a confirmed resolution closes the question. The cross folds every question asked until then, the box and the words in it are for messages again, and Work can reopen one of them alone. A question asked later shows again. Show a confirmed answer once, as your own message with its pictures and files where it was given: in place of the line that woke the project because of it, and the end of the conversation comes into view as after any message, also from old history. An answer from elsewhere moves nothing. The question no longer repeats it. Only an answer that left no such line stands under its question. A line that does not say for certain what was answered stays the gray line it is. Router uses a card with the project, question and choices. Lock answers during submission and confirmation. Keep Already answered for at least two seconds and until the pointer leaves when answered elsewhere. Ignore presses begun in the first 500ms, changed questions or actions, and repeated Enter or Space for questions and permissions. A permission is one sentence with Deny and Allow, and has no cross.",
    never: ["A card in the conversation that waits for an answer", "A sentence that explains the question", "Words that go to another question than the one that shows", "Words that are lost before their answer arrived"],
    retires: [],
  },
  {
    id: "target:replies",
    rule: "Use message text for replies and code text for code. While work runs, the line that says what runs now is the last thing of its turn, under the text, the cards and the checklist. Once the work is over and its text still appears, that line says Writing without a time. After a stop it says Stopping without a time. When the work is over and its text has appeared, that line and the checklist are gone at once. The line that says how long the work took fades in at its place at the top of the turn over motionMs.settle, once the text has moved out of its way. Neither line moves. It stands as close over the text as the other stood under it. A turn never shows two such lines. Copy of the whole reply is under its last text, 12px large, and its drawing starts where the text does. It fades in while the pointer is anywhere over the reply, on focus and until the reader has seen that it copied, and it always shows without a pointer that hovers. It takes its room from the start, so nothing moves. Your own message has no Copy and no room for one. A reply that arrives while you look appears evenly and is never faster than it can be read. What already shows keeps its place, and what comes after waits. History, a conversation that opens and reduced motion show everything at once in its place. The button to the end of the conversation floats over the messages and takes no space. Preserve document structure and heading semantics at body size. Keep tables, images and charts within the message. The one picture of a reply is large. Several pictures, and every picture of your own message, are small and never larger than they are. Each has a hairline. Pictures stand on lines of their own over the file cards. A picture that cannot be opened follows target:pictures. Use only sanitized chart output. Keep the report body, questions, links and files.",
    never: ["A screen injecting HTML", "A chart that widens the conversation", "A Copy that moves text when it shows", "Two lines about the same work", "A time that is longer than the work took", "Text that moves while it is read"],
    retires: [],
  },
  {
    id: "target:pictures",
    rule: "A picture stands in a frame that has the same size, corners and hairline while it loads, when it shows and when it cannot be opened. While it loads the frame is plain gray, after motionMs.wait so that a quick picture does not flash. When it cannot be opened, the frame stays gray with a small ImageOff in its middle, in the soft color. A frame that is large enough adds Can’t open in the text of an empty view under the icon, and a small one has the icon alone. This is the one error with an icon, a fill and small gray text, because the frame stands for the picture. The file name is in the tooltip and for screen readers. A short failure is tried again a few times without a word, and again when the computer or the network is back. After that a press on the frame tries again. A file that is gone is not asked for again.",
    never: ["A file name in place of a picture", "A frame that changes size", "Red", "Endless tries"],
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
    rule: "An empty view is one small icon and a few words. The first screen and a new project show only the message box. While something loads, the loader moves and there are no words. The loader is a ring with a quarter left open and no track, which turns evenly, once in motionMs.loading, and stands still with reduced motion. Its line is 1.5px at every size. It is as large as an icon, or 20px in the center of a view. There and at the end of a Settings row it has the soft color, and anywhere else the color of the words around it. Only a picture has a plain frame instead, as target:pictures says. What the app knows by itself shows at once: the title, the groups, the names of the rows and the controls that need no answer. Only a part that is not known yet has the loader, at the end of its row or in the place of its list, and it fails and is asked for again on its own. A row whose state is not known claims nothing, takes no press and keeps its place when the answer comes. An earlier answer stays while it is read again. A loader comes in only after motionMs.wait. A view that could not load says so in its center with Try again. A folder or one more page that could not load says so on a line of its list, which stays while it is read again. A group with nothing in it says so on a line of its own.",
    never: ["The word Loading", "A welcome text", "A loader in place of what is known", "A state that was not read"],
    retires: [],
  },
  {
    id: "target:phone",
    rule: "Keep the existing phone layout and interactions. Desktop parts and measurements do not apply to phone screens.",
    never: ["Smaller text to make a line fit"],
    retires: [],
  },
  {
    id: "target:every-case",
    rule: "Follow the approved originals and build from registered parts. A part is done when it covers rest, hover, press, selection, disabled, busy, error, long text, dark mode, narrow desktop windows and coarse pointers. A view also covers empty, loading and could not load.",
    never: ["A part that covers only the good case"],
    retires: [],
  },
] as const satisfies readonly TargetRule[];

/** The desktop has four areas. Each one owns its folder, its views and the layout classes with its prefix. */
export const UI_AREAS = {
  settings: { dir: "src/web/next/settings", prefix: "ns-" },
  profile: { dir: "src/web/next/profile", prefix: "np-" },
  chat: { dir: "src/web/next/chat", prefix: "nc-" },
  workbench: { dir: "src/web/next/workbench", prefix: "nw-" },
} as const;

/** One view in the screens.ts of its area. `file` is relative to the area folder and `name` is a named export of that file. */
export interface UiScreen {
  readonly file: string;
  readonly name: string;
}
