import { RADII_PX, STROKE_PX, TYPE_SCALE_REM } from "./ui-tokens.ts";

export type UiRuleCategory =
  | "invariants"
  | "foundations"
  | "layout"
  | "containment"
  | "controls"
  | "patterns"
  | "a11y"
  | "copy";

export type RubricPrincipleId =
  | "S1"
  | "S2"
  | "S3"
  | "S4"
  | "S5"
  | "S6"
  | "A1"
  | "A2"
  | "A3"
  | "A4"
  | "A5"
  | "A6"
  | "A7"
  | "A8"
  | "U1"
  | "U2"
  | "U3"
  | "U4"
  | "U5"
  | "U6"
  | "U7"
  | "U8";

export type UiRuleEnforcement =
  | { readonly kind: "unit-guard"; readonly guard: string }
  | { readonly kind: "machine-check"; readonly checkId: string }
  | { readonly kind: "visual-rubric"; readonly principleId: RubricPrincipleId };

export interface UiRule {
  readonly id: `ui:${string}`;
  readonly category: UiRuleCategory;
  readonly rule: string;
  readonly whenToUse: readonly string[];
  readonly neverUse: readonly string[];
  readonly enforcedBy: readonly UiRuleEnforcement[];
}

const TYPE_PX_SUMMARY = Object.values(TYPE_SCALE_REM)
  .map((rem) => rem * 16)
  .join("/");
const RADII_SUMMARY = Object.values(RADII_PX).join("/");

export const UI_RULES = [
  {
    id: "ui:neutral-surfaces",
    category: "invariants",
    rule: "Use opaque neutral surfaces in both themes except for desktop user bubbles and filled primary and destructive actions. Use color for data, status, vendor marks and link text in --link blue with a thin currentColor underline. Use line icons and text shimmer for progress.",
    whenToUse: ["All shell chrome, navigation rails, content sheets, settings cards, and icon choices."],
    neverUse: ["Pixel art", "Colored action labels"],
    enforcedBy: [
      { kind: "unit-guard", guard: "src/web/ui/icons.test.ts" },
      { kind: "visual-rubric", principleId: "S1" },
      { kind: "visual-rubric", principleId: "S4" },
    ],
  },
  {
    id: "ui:destructive-actions",
    category: "invariants",
    rule: "Use solid red --action-danger with white --action-ink for enabled desktop destructive actions. Keep all enabled states at 4.5:1 contrast or higher. Reserve --danger and --danger-soft for error feedback and retain the neutral mobile button palette.",
    whenToUse: ["Destructive buttons, delete rows, error badges, and danger states."],
    neverUse: ["bg-danger with white text", "btn-solid", "Tailwind red-* classes or #d92d20"],
    enforcedBy: [
      { kind: "unit-guard", guard: "src/web/web-guard.test.ts" },
      { kind: "unit-guard", guard: "src/web/ui-contract.test.ts" },
    ],
  },
  {
    id: "ui:no-accent-side-bar",
    category: "invariants",
    rule: "Never mark a card, row, list, or callout with a colored left or right bar. Use counts or status words for context. Desktop notification dots use the same blue --attention fill at rest, on hover, on focus and when selected.",
    whenToUse: ["Attention cards, needs-review groups, selected rows, warnings, and notices."],
    neverUse: ["inset Npx 0 0 side shadows wider than a 1px hairline", "border-left/border-right accents wider than 1px", "Tinted callout boxes with a thick leading stripe"],
    enforcedBy: [
      { kind: "unit-guard", guard: "src/web/web-guard.test.ts" },
      { kind: "visual-rubric", principleId: "S4" },
    ],
  },
  {
    id: "ui:no-middle-dot",
    category: "invariants",
    rule: "Ban U+00B7 middle-dot separators and pipe or slash metadata concatenation repository-wide; separate sibling metadata items with layout spacing (gap-2 or gap-3) or line breaks.",
    whenToUse: ["Timestamps, counts, subtitles, headers, badges, and status lines."],
    neverUse: ["Inline middle dot, pipe, or slash joining metadata tokens"],
    enforcedBy: [
      { kind: "unit-guard", guard: "src/code-hygiene.test.ts" },
      { kind: "machine-check", checkId: "dot-joined" },
      { kind: "visual-rubric", principleId: "S6" },
    ],
  },
  {
    id: "ui:solid-opaque-states",
    category: "invariants",
    rule: "Ban non-allowlisted alpha transparency and opacity dimming across content, icons, status dots, disabled controls, and offline states; use 100% opaque semantic color tokens.",
    whenToUse: ["Disabled buttons/inputs, offline indicators, empty states, status dots, badges, and drag zones."],
    neverUse: ["disabled:opacity-*", "bg-*/NN or text-*/NN alpha dimming", "color-mix(... transparent) for content colors"],
    enforcedBy: [
      { kind: "unit-guard", guard: "src/web/ui-contract.test.ts" },
      { kind: "unit-guard", guard: "src/web/lib/palette.test.ts" },
      { kind: "visual-rubric", principleId: "S1" },
    ],
  },
  {
    id: "ui:no-centered-workbench-modal",
    category: "containment",
    rule: "Never open a centered scrimmed modal dialog for workbench editing, inspection, or preview; use inline expansion, anchored popovers, the right WorkPanel, or non-modal split panes. Centered dialogs are reserved for brief creation, irreversible confirmations (max-w-110), app-level Settings on roomy viewports, and the frameless Image Lightbox.",
    whenToUse: ["Editing, inspecting files or Workers, and quick Router follow-ups."],
    neverUse: ["Centered scrimmed modal for project workflows or ordinary file preview."],
    enforcedBy: [
      { kind: "unit-guard", guard: "src/web/ui/ui-standard.test.tsx" },
      { kind: "visual-rubric", principleId: "U6" },
    ],
  },
  {
    id: "ui:zero-explanatory-gray-copy",
    category: "copy",
    rule: "Zero explanatory gray helper captions and zero lecturing empty-state paragraphs; shell UI uses concise sentence-case English, unified status verbs (Working…), and Unicode ellipsis (…).",
    whenToUse: ["All shell labels, controls, headers, empty states, and status rows."],
    neverUse: ["Helper captions repeating a control's verb", "Three ASCII dots (...) instead of …", "Explanatory prose under settings inputs"],
    enforcedBy: [
      { kind: "visual-rubric", principleId: "S6" },
      { kind: "visual-rubric", principleId: "A7" },
    ],
  },
  {
    id: "ui:primary-actions",
    category: "foundations",
    rule: "Use solid blue --action-primary with white --action-ink for desktop user bubbles, enabled send buttons and primary actions. Keep composers and decisions on the neutral raised surface. Use the Settings blue for enabled desktop switches.",
    whenToUse: ["PM composer send buttons, ask/gate waiting cards, and user message bubbles."],
    neverUse: ["Per-conversation action colors", "Multiple competing accent hues in one view"],
    enforcedBy: [
      { kind: "unit-guard", guard: "src/web/ui/ui-standard.test.tsx" },
      { kind: "unit-guard", guard: "src/web/ui-contract.test.ts" },
      { kind: "visual-rubric", principleId: "S1" },
    ],
  },
  {
    id: "ui:token-and-scale-discipline",
    category: "foundations",
    rule: `Zero bare hex literals outside :root tokens, radii limited to ${RADII_SUMMARY}px, registered rem type tiers (${TYPE_PX_SUMMARY}px at 16px root), System font weights 400/500/600/700 only, standard easing curves, and ${STROKE_PX.hairline}px borders.`,
    whenToUse: ["Every stylesheet declaration and component className in src/web/."],
    neverUse: ["Arbitrary hex colors in components or CSS rules", "Off-scale radii (1px/3px/6px/10px)", "Fixed px font sizes or widths"],
    enforcedBy: [
      { kind: "unit-guard", guard: "src/web/ui-contract.test.ts" },
      { kind: "unit-guard", guard: "src/web/ui-scale.test.tsx" },
      { kind: "machine-check", checkId: "off-scale-font" },
      { kind: "machine-check", checkId: "thick-line" },
    ],
  },
  {
    id: "ui:single-primary-action",
    category: "controls",
    rule: "At most one primary filled action per screen or card; destructive confirmations name the exact verb (never generic OK or Confirm) and match the four-tier confirmation ladder.",
    whenToUse: ["Dialogs, decision cards, drawers, toolbars, and settings forms."],
    neverUse: ["Two competing primary buttons in the same view or card", "Generic OK/Confirm labels on destructive actions"],
    enforcedBy: [
      { kind: "visual-rubric", principleId: "A1" },
      { kind: "visual-rubric", principleId: "U4" },
    ],
  },
  {
    id: "ui:no-box-in-box",
    category: "controls",
    rule: "Never nest a bordered box inside another bordered box; separate desktop Profile and Settings groups with spacing alone, keep tags and inline code flat without borders, and match concentric inner corners on full-bleed footer rows.",
    whenToUse: ["Cards, group panels, ask/gate cards, event strips, and settings sections."],
    neverUse: ["Bordered cards nested inside bordered cards", "Bordered pill badges inside bordered containers"],
    enforcedBy: [
      { kind: "machine-check", checkId: "box-in-box" },
      { kind: "unit-guard", guard: "src/web/card-corners.test.tsx" },
      { kind: "visual-rubric", principleId: "S4" },
    ],
  },
  {
    id: "ui:desktop-zero-clip-floor",
    category: "layout",
    rule: "Across all four interface scales and wide/narrow desktop viewports, keep scrollWidth <= innerWidth with zero clipping, provide title attributes on every truncated label, and align top bar, list, chat, and side panel edges.",
    whenToUse: ["All desktop layouts, headers, narrow columns, tables, and side-by-side composers."],
    neverUse: ["Horizontal page overflow", "Silent text clipping without ellipsis + title", "Misaligned sibling composer docks"],
    enforcedBy: [
      { kind: "machine-check", checkId: "page-overflow" },
      { kind: "machine-check", checkId: "clipped" },
      { kind: "machine-check", checkId: "truncated-no-title" },
      { kind: "machine-check", checkId: "composer-row" },
    ],
  },
  {
    id: "ui:focus-and-escape-stack",
    category: "a11y",
    rule: "Keyboard focus uses a 2px --border-focus outline without Tailwind 4 outline-none conflicts. Desktop message composers and New PM text fields use an active fill and add a 2px --composer-line-focus outline on Tab or Shift+Tab entry until blur or pointer press. New PM also shows this outline when a keyboard menu selection moves focus into a text field. Forced colors use a system outline on the focused field. Escape consumes one layer at a time (IME -> menu -> popover -> modal -> local interrupt) and restores focus to the trigger.",
    whenToUse: ["Every interactive control, dialog, popover, menu, and interruptible view."],
    neverUse: ["outline-none paired with focus-visible:outline-2", "Escape dismissing multiple stacked overlays at once"],
    enforcedBy: [
      { kind: "unit-guard", guard: "src/web/web-guard.test.ts" },
      { kind: "unit-guard", guard: "src/web/info-style.test.tsx" },
      { kind: "visual-rubric", principleId: "U1" },
    ],
  },
  {
    id: "ui:mobile-baseline-non-regression",
    category: "layout",
    rule: "Desktop polish work must preserve existing 44px .touch-target hit areas, 16px coarse-pointer input font floor, 100dvh viewport lock, and safe-area inset guards.",
    whenToUse: ["Any shared primitive or shell stylesheet change."],
    neverUse: ["Removing .touch-target or coarse-pointer 16px input rules", "Direct env(safe-area-inset-*) calls in components"],
    enforcedBy: [{ kind: "unit-guard", guard: "src/web/ui/ui-standard.test.tsx" }],
  },
  {
    id: "ui:rem-4px-spatial-grid",
    category: "foundations",
    rule: "All layout spacing, padding, gaps, and control dimensions follow the rem 4px spatial grid with registered 2px offsets (SPACE_REM in 0.25rem steps plus semantic spacing tokens); physical px is restricted to the closed 6-category PHYSICAL_PX_ALLOWLIST.",
    whenToUse: ["All shell panels, headers, cards, lists, dialogs, and controls."],
    neverUse: ["Physical px layout padding/margin/width in panels or lists", "Off-grid half-step Tailwind utilities (gap-1.5, p-2.5, h-6.5, size-3.5)"],
    enforcedBy: [
      { kind: "unit-guard", guard: "src/web/ui-contract.test.ts" },
      { kind: "unit-guard", guard: "src/web/web-guard.test.ts" },
      { kind: "visual-rubric", principleId: "S3" },
      { kind: "visual-rubric", principleId: "A4" },
    ],
  },
  {
    id: "ui:semantic-type-roles",
    category: "foundations",
    rule: "Shell text binds to TYPE_ROLES (@utility type-*). The document body supplies --text-body to chat, Router and portals. Desktop user messages, assistant prose, lists, reports and drafts read at 0.9375rem with regular weight, message code at 0.875rem and secondary text at --text-minor or --text-xs. Desktop chat Worked for and execution status lines use type-prose at body size in secondary color; other secondary text stays at --text-minor or --text-xs. Desktop Work lists use body for titles, nav for sections and label for times and states. Phone type-prose retains --text-minor. Never override --text-body.",
    whenToUse: ["Every page title, panel title, prose block, control, list row, section label, meta caption, and code surface."],
    neverUse: ["Ad-hoc text-*/leading-* combinations outside TYPE_ROLES", "Overriding --text-body on desktop containers", "Hard-coding text-body on chat or Settings text that should inherit the reading size", "Section actions larger than their sectionLabel", "Vertically centering sibling texts of different type roles in one row instead of aligning their baselines"],
    enforcedBy: [
      { kind: "unit-guard", guard: "src/web/ui-contract.test.ts" },
      { kind: "machine-check", checkId: "type-role-combo" },
      { kind: "machine-check", checkId: "baseline-skew" },
      { kind: "visual-rubric", principleId: "S2" },
      { kind: "visual-rubric", principleId: "A5" },
    ],
  },
  {
    id: "ui:concentric-radii",
    category: "foundations",
    rule: `Corner radii use the registered ladder (${RADII_SUMMARY}px) plus full circles; every nested rounded element with corner coupling satisfies R_in = max(4px, R_out - inset) (or R_out - 1px for full-bleed bordered rows).`,
    whenToUse: ["Shell sheets, cards, dialogs, popovers, buttons, switches, list rows, and embedded controls."],
    neverUse: ["Odd or off-ladder radii such as 11px tiles", "8px buttons tucked directly inside 12px cards at 8px inset"],
    enforcedBy: [
      { kind: "unit-guard", guard: "src/web/ui-contract.test.ts" },
      { kind: "unit-guard", guard: "src/web/web-guard.test.ts" },
      { kind: "machine-check", checkId: "concentric-radius" },
      { kind: "visual-rubric", principleId: "S4" },
      { kind: "visual-rubric", principleId: "A8" },
    ],
  },
  {
    id: "ui:pill-circle-shapeless",
    category: "controls",
    rule: "All desktop composers use 28px corners with circular actions. Multiline form fields use 12px corners. Interactive and grouped controls are pills: single-line fields, reply fields, buttons, segmented tabs, sidebar and Router rows, dropdown triggers and single-line bubbles. Icon-only buttons are 32px circles, transparent at rest, lightly filled on hover and filled when active. Interactive controls are separated from their surroundings by fill alone and never by a 1px outline; dividers, field focus rings and graph nodes keep their lines. Text, headings and dividers have no shape. Wrapping bubbles use the 24px bubble radius and wrapping decision options the 16px card radius. Selected rows, tabs and categories fill their pill and carry --shadow-selected; other shadows belong only to overlays.",
    whenToUse: ["Sidebar, header toolbars, work panel tabs, Settings categories and controls, message bubbles, and terminal tools."],
    neverUse: ["8px or 12px boxed rows, categories or header icon tiles", "Outlined buttons, fields, triggers, chips or tags", "Square, outlined or underlined selection on desktop", "Shadows on resting bubbles or buttons"],
    enforcedBy: [
      { kind: "unit-guard", guard: "src/web/ui/ui-standard.test.tsx" },
      { kind: "visual-rubric", principleId: "S4" },
    ],
  },
  {
    id: "ui:unified-control-and-icon-scale",
    category: "controls",
    rule: "Headers lock to h-11 (popovers h-10), inputs/selects/standard rows to h-8, comfortable rows to min-h-10, icon buttons to size-8 (size-4 SVG) or size-6 (size-3 SVG), switches to h-6 w-10 p-1, and linear icons to the 4-tier rem scale.",
    whenToUse: ["Shared UI primitives, header toolbars, settings forms, menus, and list rows."],
    neverUse: ["size-pixel* utilities on vector icons or Button defaults", "Mixed icon button heights inside the same header", "h-6.5, h-7.5, or h-5.5 control heights"],
    enforcedBy: [
      { kind: "unit-guard", guard: "src/web/web-guard.test.ts" },
      { kind: "unit-guard", guard: "src/web/ui/ui-standard.test.tsx" },
      { kind: "machine-check", checkId: "header-button-uniformity" },
      { kind: "visual-rubric", principleId: "A3" },
      { kind: "visual-rubric", principleId: "A8" },
    ],
  },
  {
    id: "ui:keyline-and-rem-bleed",
    category: "layout",
    rule: "Panel headers, content, and interactive rows share the --panel-pad-x keyline across all scales and container widths via rem-symmetric --row-bleed-x hover bleed, while Settings uses a centered clamped card column (.settings-col) with aligned page and detail headers, eliminating 1.5px-12px near-miss edge drift.",
    whenToUse: ["Right WorkPanel views, virtual lists, navigation columns, and Settings pages."],
    neverUse: ["Physical -8px / calc(100% + 16px) hover bleed", "Container queries overriding header padding without updating --panel-pad-x", "1.5px-12px near-miss left edges"],
    enforcedBy: [
      { kind: "machine-check", checkId: "header-keyline-sync" },
      { kind: "machine-check", checkId: "ragged-edge" },
      { kind: "visual-rubric", principleId: "A2" },
      { kind: "visual-rubric", principleId: "S3" },
    ],
  },
  {
    id: "ui:single-source-work-status",
    category: "patterns",
    rule: "Every Worker and Task status glyph and the busy spinner come from one module, src/web/ui/status-glyphs.tsx (WORK_STATUS_GLYPHS, WorkStatusGlyph, BusyIcon). Surfaces render them only through WorkStatusIcon, and Task Graph step cards and bound Worker headers resolve WorkStatus through resolveWorkerHeaderStatus and nodeWorkStatusOf. User decisions map to waiting and review failures to failed. Glyphs are thin 16px outlines on one radius and one stroke with no background fill: blue clock for waiting on you, purple clock for waiting on PM, green arc for running (spinning), green check for done, dashed grey ring for not started, grey chevron for skipped, and red ring with slash for failed and cancelled; flagged has no mark and shows its word alone. Desktop and phone share the table; the status word sits beside the glyph only where the table sets its desktop or phone label flag. Flagged shows its word on both shells because it has no glyph, and failed and cancelled, and waiting and waiting on PM, keep their word on phone because the shared glyph cannot tell each pair apart. Clock, CircleX and countdown icons outside Worker status stay lucide.",
    whenToUse: ["Task Graph step rows, Worker lists, Worker detail headers, and busy indicators."],
    neverUse: ["Independent status heuristics that disagree between a Task Graph step card and its Worker detail header", "Mapping review FAIL to flagged instead of failed", "Status glyphs that escape the 16px canvas", "Lucide status icons, local status SVGs or background-filled status marks outside status-glyphs.tsx"],
    enforcedBy: [
      { kind: "unit-guard", guard: "src/web/work-status.test.ts" },
      { kind: "unit-guard", guard: "src/web/components/status-icon-guard.test.ts" },
      { kind: "machine-check", checkId: "status-icon-sync" },
      { kind: "visual-rubric", principleId: "U2" },
      { kind: "visual-rubric", principleId: "U6" },
    ],
  },
] as const satisfies readonly UiRule[];

export type UiRuleId = (typeof UI_RULES)[number]["id"];
export const UI_RULE_IDS: readonly UiRuleId[] = UI_RULES.map((entry) => entry.id);
export const UI_RULE_ID_SET: ReadonlySet<string> = new Set(UI_RULE_IDS);

export interface ContainmentOption {
  readonly surface: string;
  readonly scrim: "none" | "warm-30" | "warm-46" | "deep-82" | "inlaid-workspace";
  readonly whenToUse: string;
  readonly neverUse: string;
}

export const CONTAINMENT_MATRIX: readonly ContainmentOption[] = [
  {
    surface: "Inline Expansion",
    scrim: "none",
    whenToUse: "Short contextual detail, step logs, inline confirmation bar, or quick field edit inside an existing card/row.",
    neverUse: "Multi-section configuration or full-document previews.",
  },
  {
    surface: "Popover",
    scrim: "none",
    whenToUse: "Anchored lightweight pickers, quota detail, or quick Router reply tied to a specific trigger.",
    neverUse: "Long-lived editing sessions or full settings views.",
  },
  {
    surface: "Dropdown Menu",
    scrim: "none",
    whenToUse: "Discrete action lists (2 to 8 commands) triggered from a button or row overflow trigger.",
    neverUse: "Multi-field forms or nested sub-forms.",
  },
  {
    surface: "Right WorkPanel",
    scrim: "none",
    whenToUse: "The work list (needs you, in progress, recent, full history), Worker detail, the PM profile and its drill-downs, side chats, and unified pure-white file preview.",
    neverUse: "Opening a centered modal for Worker inspection or file preview.",
  },
  {
    surface: "Non-Modal Split Pane",
    scrim: "none",
    whenToUse: "Persistent companion surfaces such as the bottom Project Terminal.",
    neverUse: "Blocking the rest of the workbench with a backdrop scrim.",
  },
  {
    surface: "Full-Workspace Page",
    scrim: "none",
    whenToUse: "Full Router workbench and app Settings when there is not room for a bounded overlay.",
    neverUse: "Replacing a project conversation to show a lightweight preference on a roomy screen.",
  },
  {
    surface: "Settings Dialog",
    scrim: "warm-46",
    whenToUse: "App-level Settings on roomy viewports: workbench remains visible but inactive. Keep category navigation, header keylines and dialog height stable across tabs.",
    neverUse: "Project details, editing or transactional confirmation.",
  },
  {
    surface: "Image Lightbox",
    scrim: "deep-82",
    whenToUse: "Any image opened from chat, reports, deliverables, staged uploads, or project files, floated frameless at about 84% by 82% of the app window on one deep 82% scrim, with a solid name and size tag top left, Close top right, a solid zoom pill (zoom out, level, zoom in, Fit, 1:1) bottom center, and solid file actions bottom right; wheel or pinch zooms at the pointer, drag pans, and pressing the blank scrim closes it.",
    neverUse: "Wrapping the image in a white framed window, title bar, or solid dark canvas, translucent ghost controls, showing an image squeezed into the side panel, or opening text, code, PDF, audio, or video in the lightbox.",
  },
  {
    surface: "Centered Modal Dialog",
    scrim: "warm-30",
    whenToUse: "Brief focused creation (New PM) or irreversible Tier-3 confirmation (max-w-110).",
    neverUse: "Workbench editing, file previews, or multi-tab configuration.",
  },
];

export interface ActionTier {
  readonly variant: string;
  readonly role: string;
  readonly surface: string;
}

export const ACTION_HIERARCHY: readonly ActionTier[] = [
  { variant: "default", role: "Primary action", surface: "Desktop primary, send and .info-action-primary use --action-primary with --action-ink" },
  { variant: "outline", role: "Secondary affirmative or neutral raised button", surface: "Solid --slot-bg fill without an outline, --slot-hover on hover" },
  { variant: "ghost", role: "Tertiary toolbar trigger or quiet icon action", surface: "Transparent rest, solid --hover on hover" },
  { variant: ".info-action", role: "Inline row action inside Info and Settings groups", surface: "Flat row text action in Info; neutral pill button in Settings cards" },
  { variant: ".info-action-danger", role: "Inline destructive row trigger in Info and Settings", surface: "Desktop --action-danger with --action-ink" },
  { variant: "destructive", role: "Explicit destructive confirmation button", surface: "Desktop --action-danger with --action-ink" },
];

export interface InteractionStateSpec {
  readonly state: string;
  readonly visualRule: string;
}

export const INTERACTION_STATES: readonly InteractionStateSpec[] = [
  { state: "Rest", visualRule: "Opaque semantic surface and 1px border; zero resting alpha dimming." },
  { state: "Hover", visualRule: "Shift fill one solid step (--hover, --action-primary-hover, --action-danger-hover). Never lift with glow." },
  { state: "Focus-Visible", visualRule: "2px solid --border-focus outline (offset 1px) or field-focus ring; never suppressed by outline-none." },
  { state: "Pressed", visualRule: "Shift fill one solid darker step (--action-primary-press, --action-danger-press, or subtle solid mix) at 120ms." },
  { state: "Selected", visualRule: "Fill the pill or circle with a neutral selection color plus --shadow-selected on rows, tabs and categories. Menus mark selection with a checkmark. Desktop menu highlights fill the row edge to edge on hover or keyboard focus, clipped only by the menu corners." },
  { state: "Disabled", visualRule: "100% opaque muted fill and accessible ink (never opacity-40/50/60)." },
  { state: "Invalid", visualRule: "1px --danger border and concise inline error text in --danger." },
  { state: "Read-Only / Offline", visualRule: "Solid neutral fill and solid muted indicator token; never translucent dot." },
];

export interface ConfirmationTier {
  readonly tier: 0 | 1 | 2 | 3;
  readonly name: string;
  readonly pattern: string;
  readonly whenToUse: string;
}

export const CONFIRMATION_TIERS: readonly ConfirmationTier[] = [
  { tier: 0, name: "Immediate / Reversible", pattern: "Apply immediately without confirmation", whenToUse: "Pinning, collapsing, switching scale, or easily reversible toggles." },
  { tier: 1, name: "Second-Click Armed", pattern: "Inline button arms in place (e.g. Skip -> Skip?)", whenToUse: "Low-blast-radius row actions inside dense lists or Worker controls." },
  { tier: 2, name: "Inline Confirmation Bar", pattern: "Expand inline bar inside the card/row with named verb + Cancel", whenToUse: "Scoped destructive or state-reset actions tied to one section." },
  { tier: 3, name: "Confirmation Modal", pattern: "Centered max-w-110 dialog with warm 30% scrim and named destructive verb", whenToUse: "Irreversible high-impact actions (deleting a PM, removing data, or signing out)." },
];
