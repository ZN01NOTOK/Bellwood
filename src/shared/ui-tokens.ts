export const UI_THEMES = ["dark", "light", "system"] as const;
export type UiTheme = (typeof UI_THEMES)[number];
export const DEFAULT_UI_THEME: UiTheme = "system";
export type ResolvedTheme = Exclude<UiTheme, "system">;
export const UI_THEME_LABELS: Readonly<Record<UiTheme, string>> = { dark: "Dark", light: "Light", system: "System" };

export const UI_SCALES = ["sm", "md", "lg", "xl"] as const;
export type UiScale = (typeof UI_SCALES)[number];
export const DEFAULT_UI_SCALE: UiScale = "md";

export const UI_SCALE_LABELS: Readonly<Record<UiScale, string>> = {
  sm: "Compact",
  md: "Default",
  lg: "Large",
  xl: "XL",
};

// Root px at a 16px browser default; styles.css declares matching percentages.
export const UI_SCALE_ROOT_PX: Readonly<Record<UiScale, number>> = {
  sm: 14.5,
  md: 16,
  lg: 17.5,
  xl: 19,
};

export const TYPE_SCALE_REM = {
  xs: 0.75,
  caption: 0.6875,
  label: 0.8125,
  nav: 0.875,
  section: 1.0625,
  compact: 0.8,
  minor: 0.84375,
  body: 0.9375,
  title: 1,
  heading: 1.125,
  pairing: 1.25,
  display: 1.375,
  stat: 1.5,
} as const;
export type TypeTier = keyof typeof TYPE_SCALE_REM;

export const SPACE_REM = {
  0: 0,
  px6: 0.375,
  px10: 0.625,
  px14: 0.875,
  px18: 1.125,
  px2: 0.125,
  1: 0.25,
  2: 0.5,
  3: 0.75,
  4: 1,
  5: 1.25,
  6: 1.5,
  8: 2,
} as const;
export type SpaceToken = keyof typeof SPACE_REM;

export const SEMANTIC_SPACING_REM = {
  "--panel-pad-x": 1.25,
  "--panel-pad-top": 1,
  "--panel-pad-bottom": 1.5,
  "--header-height": 2.75,
  "--popover-header-height": 2.5,
  "--header-pad-start": 1.25,
  "--header-pad-icon-edge": 0.75,
  "--row-bleed-x": 0.5,
  "--section-pad-y": 0.75,
  "--section-pad-y-lg": 1,
  "--card-pad": 1,
  "--card-pad-compact": 0.75,
} as const;
export type SemanticSpacingToken = keyof typeof SEMANTIC_SPACING_REM;

export interface PhysicalPxAllowlistEntry {
  readonly id:
    | "strokes-and-indicators"
    | "native-topbar-hardware-lock"
    | "shell-divider"
    | "pane-resize-handle"
    | "viewport-and-coarse-floor"
    | "radii-shadows-and-masks";
  readonly description: string;
  readonly examples: readonly string[];
}

export const PHYSICAL_PX_ALLOWLIST: readonly PhysicalPxAllowlistEntry[] = [
  {
    id: "strokes-and-indicators",
    description: "1px hairlines, 2px focus/dashed/halo/tab-indicator strokes, 3px blockquote bar, and 1.35px checklist rail.",
    examples: ["1px", "2px", "3px", "1.35px"],
  },
  {
    id: "native-topbar-hardware-lock",
    description: "44px header matching the macOS traffic light region.",
    examples: ["--topbar-height: 44px"],
  },
  {
    id: "shell-divider",
    description: "Hairline separating the work panel from the conversation.",
    examples: ["--shell-gap: 1px"],
  },
  {
    id: "pane-resize-handle",
    description: "Resize hit area at the zero-width joint between the project list and conversation.",
    examples: ['.pane-handle[data-seam="joint"]', "6px", "-3px"],
  },
  {
    id: "viewport-and-coarse-floor",
    description: "Desktop minimum window bounds (960x560), 719px/720px media breakpoints, and coarse-pointer 44px touch target / 16px input floor.",
    examples: ["719px", "720px", "44px", "max(16px, var(--text-body))"],
  },
  {
    id: "radii-shadows-and-masks",
    description: "Harmonic border radii (4/8/12px), elevation shadows, scroll fade masks, and -2px inset focus outline offsets.",
    examples: ["4px", "8px", "12px", "9999px", "outline-offset: -2px"],
  },
];

export const FONT_WEIGHTS = [400, 500, 600, 700] as const;

export const ALLOWED_LINE_HEIGHTS = {
  tight: "1rem",
  workMeta: "1.125rem",
  single: "1.25rem",
  body: "1.375rem",
  pageTitle: "1.5rem",
  display: "1.75rem",
  stat: "2rem",
  prose: 1.625,
  code: 1.5,
} as const;
export type AllowedLineHeightKey = keyof typeof ALLOWED_LINE_HEIGHTS;

export interface TypeRoleSpec {
  readonly utility: `type-${string}`;
  readonly tier: TypeTier;
  readonly weight: (typeof FONT_WEIGHTS)[number];
  readonly lineHeight: (typeof ALLOWED_LINE_HEIGHTS)[AllowedLineHeightKey];
  readonly letterSpacing?: string;
  readonly tabularNums?: boolean;
  readonly fontFamily?: "ui" | "code";
}

export const TYPE_ROLES = {
  pageTitle: {
    utility: "type-page-title",
    tier: "title",
    weight: 600,
    lineHeight: ALLOWED_LINE_HEIGHTS.pageTitle,
    letterSpacing: "-0.01em",
  },
  panelTitle: {
    utility: "type-panel-title",
    tier: "body",
    weight: 600,
    lineHeight: ALLOWED_LINE_HEIGHTS.single,
    letterSpacing: "-0.005em",
  },
  prose: {
    utility: "type-prose",
    tier: "body",
    weight: 400,
    lineHeight: ALLOWED_LINE_HEIGHTS.prose,
  },
  control: {
    utility: "type-control",
    tier: "minor",
    weight: 500,
    lineHeight: ALLOWED_LINE_HEIGHTS.single,
  },
  row: {
    utility: "type-row",
    tier: "minor",
    weight: 400,
    lineHeight: ALLOWED_LINE_HEIGHTS.single,
  },
  workTitle: { utility: "type-work-title", tier: "body", weight: 400, lineHeight: ALLOWED_LINE_HEIGHTS.single },
  workSection: { utility: "type-work-section", tier: "nav", weight: 600, lineHeight: ALLOWED_LINE_HEIGHTS.single },
  workCount: { utility: "type-work-count", tier: "nav", weight: 400, lineHeight: ALLOWED_LINE_HEIGHTS.single },
  workLink: { utility: "type-work-link", tier: "nav", weight: 500, lineHeight: ALLOWED_LINE_HEIGHTS.single },
  workMeta: { utility: "type-work-meta", tier: "label", weight: 400, lineHeight: ALLOWED_LINE_HEIGHTS.workMeta, tabularNums: true },
  workReference: { utility: "type-work-reference", tier: "label", weight: 500, lineHeight: ALLOWED_LINE_HEIGHTS.workMeta },
  sectionLabel: {
    utility: "type-section-label",
    tier: "minor",
    weight: 600,
    lineHeight: ALLOWED_LINE_HEIGHTS.single,
  },
  meta: {
    utility: "type-meta",
    tier: "xs",
    weight: 400,
    lineHeight: ALLOWED_LINE_HEIGHTS.tight,
    tabularNums: true,
  },
  metaWrap: {
    utility: "type-meta-wrap",
    tier: "xs",
    weight: 400,
    lineHeight: ALLOWED_LINE_HEIGHTS.single,
  },
  metaAction: {
    utility: "type-meta-action",
    tier: "xs",
    weight: 500,
    lineHeight: ALLOWED_LINE_HEIGHTS.tight,
  },
  pill: {
    utility: "type-pill",
    tier: "xs",
    weight: 600,
    lineHeight: ALLOWED_LINE_HEIGHTS.tight,
  },
  code: {
    utility: "type-code",
    tier: "xs",
    weight: 400,
    lineHeight: ALLOWED_LINE_HEIGHTS.code,
    tabularNums: true,
    fontFamily: "code",
  },
  settingsStat: {
    utility: "type-settings-stat",
    tier: "display",
    weight: 700,
    lineHeight: ALLOWED_LINE_HEIGHTS.display,
    letterSpacing: "-0.01em",
    tabularNums: true,
  },
  pairingCode: {
    utility: "type-pairing-code",
    tier: "pairing",
    weight: 700,
    lineHeight: ALLOWED_LINE_HEIGHTS.display,
    tabularNums: true,
    fontFamily: "code",
  },
} as const satisfies Record<string, TypeRoleSpec>;
export type TypeRole = keyof typeof TYPE_ROLES;

export const FONT_STACKS = {
  ui: '-apple-system, BlinkMacSystemFont, "SF Pro Text", "Noto Sans CJK SC", system-ui, sans-serif',
  code: '"SF Mono", "Noto Sans Mono", "Ubuntu Mono", ui-monospace, monospace',
} as const;

export const RADII_PX = {
  xs: 4,
  sm: 8,
  panel: 12,
  card: 16,
  menu: 20,
  bubble: 24,
  shell: 28,
  pill: 9999,
} as const;

export const CONCENTRIC_RADIUS_TOLERANCE_PX = 2;

export const ALLOWED_TAILWIND_RADII = [
  "rounded-xs",
  "rounded-sm",
  "rounded-t-sm",
  "rounded-panel",
  "rounded-t-panel",
  "rounded-b-panel",
  "rounded-card",
  "rounded-menu",
  "rounded-bubble",
  "rounded-shell",
  "rounded-pill",
  "rounded-full",
  "rounded-none",
] as const;

export const CONTROL_HEIGHT_REM = {
  header: 2.75,
  popoverHeader: 2.5,
  buttonDefault: 2.25,
  buttonSm: 2,
  iconButton: 2,
  iconButtonXs: 1.5,
  input: 2,
  switchTrack: 1.25,
  rowStandard: 2,
  rowComfortableMin: 2.5,
} as const;

export const ICON_SIZE_REM = {
  micro: 0.75,
  standard: 1,
  rail: 1.25,
  hero: 2,
} as const;

export const STROKE_PX = {
  hairline: 1,
  focusRing: 2,
  dropZoneDashed: 2,
  dotHalo: 2,
} as const;

export const SHELL_GEOMETRY_PX = {
  topbarHeight: 44,
  shellGap: 1,
} as const;

export const MOTION_MS = {
  press: 120,
  enter: 120,
  surface: 160,
  hop: 520,
  pour: 700,
} as const;

export const MOTION_EASING = {
  standard: "cubic-bezier(0.4, 0, 0.2, 1)",
  decelerate: "cubic-bezier(0.2, 0.9, 0.3, 1)",
  spring: "cubic-bezier(0.3, 1.5, 0.6, 1)",
} as const;

const DESKTOP_ACTION_COLORS = {
  "--action-ink": "#ffffff",
  "--action-primary": "#2468d4",
  "--action-primary-hover": "#1c59bb",
  "--action-primary-press": "#164b9f",
  "--action-danger": "#ce1426",
  "--action-danger-hover": "#b51020",
  "--action-danger-press": "#990d1a",
} as const;

// Solid opaque semantic tokens declared on :root in src/web/styles.css.
export const SOLID_COLOR_TOKENS = {
  "--rail-ink": "#171717",
  "--rail-ink-soft": "#505050",
  "--rail-danger": "#ac4133",
  "--rail-warn": "#996000",
  "--sand": "#797979",
  "--list-ink": "#171717",
  "--list-ink-soft": "#505050",
  "--list-ink-disabled": "#777777",
  "--attention": "#2868a6",
  "--list-field": "#eeeeee",
  "--list-field-line": "#eeeeee",
  "--row-hover": "#f2f2f2",
  "--row-selected": "#ededed",
  "--row-selected-ink": "#171717",
  "--row-selected-ink-soft": "#505050",
  "--brand-ink": "#171717",
  "--select-line": "#171717",
  "--background": "#ffffff",
  "--panel": "#f4f4f4",
  "--hover": "#efefef",
  "--hover-strong": "#ebebeb",
  "--open": "#f4f4f4",
  "--foreground": "#171717",
  "--foreground-soft": "#505050",
  "--primary-foreground": "#ffffff",
  "--muted-foreground": "#626262",
  "--border": "#ebebeb",
  "--border-strong": "#d4d4d4",
  "--border-hover": "#bbbbbb",
  "--border-focus": "#171717",
  "--composer-line": "#f4f4f4",
  "--composer-line-focus": "#787878",
  "--disabled": "#f4f4f4",
  "--disabled-foreground": "#777777",
  "--disabled-border": "#d4d4d4",
  "--link": "#0a58ca",
  ...DESKTOP_ACTION_COLORS,
  "--send": "#171717",
  "--send-hover": "#343434",
  "--send-press": "#484848",
  "--send-ink": "#ffffff",
  "--send-disabled": "#f4f4f4",
  "--send-disabled-ink": "#777777",
  "--warn": "#fff4e0",
  "--warn-foreground": "#8a4b00",
  "--danger": "#9c3b2e",
  "--danger-soft": "#efefef",
  "--danger-hover": "#ebebeb",
  "--danger-press": "#e0e0e0",
  "--success": "#15803d",
  "--caution": "#dba10b",
  "--slot-bg": "#f4f4f4",
  "--slot-hover": "#ebebeb",
  "--slot-press": "#e0e0e0",
  "--slot-ink": "#171717",
  "--slot-ink-soft": "#505050",
  "--checklist-rail": "#cccccc",
  "--checklist-done-text": "#505050",
  "--checklist-muted-text": "#626262",
  "--graph-paper": "#f5f5f5",
  "--graph-muted-mark": "#898989",
  "--graph-caption": "#757575",
  "--graph-action": "#e4e4e4",
  "--graph-track": "#bdbdbd",
  "--graph-edge": "#d4d4d4",
  "--graph-edge-context": "#e2e2e2",
  "--graph-edge-path": "#454545",
  "--lightbox-control": "#262626",
  "--lightbox-control-hover": "#383838",
  "--lightbox-control-press": "#454545",
  "--lightbox-control-border": "#4a4a4a",
  "--lightbox-control-ink": "#f5f5f5",
  "--lightbox-control-ink-soft": "#b5b5b5",
  "--lightbox-control-disabled-ink": "#8f8f8f",
  "--graph-done-bg": "#e6f2ec",
  "--graph-done-ink": "#2a6a50",
  "--graph-skipped-bg": "#efefef",
  "--graph-skipped-ink": "#555555",
  "--graph-running-bg": "#eaf4fc",
  "--graph-running-ink": "#24507f",
  "--graph-waiting-bg": "#fff4e0",
  "--graph-waiting-ink": "#8a4b00",
  "--graph-flagged-bg": "#f1ecf7",
  "--graph-flagged-border": "#d6c9e8",
  "--graph-flagged-ink": "#5e3d86",
  "--graph-pm-bg": "#f1ecf7",
  "--graph-pm-ink": "#5e3d86",
  "--graph-failed-bg": "#f6ebe7",
  "--graph-failed-ink": "#9c3b2e",
  "--graph-pending-bg": "#efefef",
  "--graph-pending-ink": "#555555",
  "--graph-cancelled-bg": "#efefef",
  "--graph-cancelled-ink": "#555555",
  "--settings-sheet": "#f4f4f4",
  "--preferences-surface": "#ffffff",
  "--preferences-line": "#e3e3e3",
  "--preferences-chosen": "#e8e8e8",
  "--preferences-hover": "#f2f2f2",
  "--preferences-menu": "#ffffff",
  "--preferences-switch": "#3883fa",
  "--preferences-switch-press": "#2874e5",
  "--preferences-switch-off": "#8a8a8a",
  "--preferences-thumb": "#ffffff",
  "--settings-border": "#ebebeb",
  "--settings-divider": "#efefef",
  "--settings-hover": "#efefef",
  "--settings-hover-strong": "#ebebeb",
  "--settings-disabled": "#f4f4f4",
  "--control-selected": "#171717",
  "--control-selected-hover": "#343434",
  "--control-selected-surface": "#f4f4f4",
  "--control-selected-surface-hover": "#ebebeb",
  "--control-selected-border": "#d4d4d4",
  "--control-positive": "#171717",
  "--control-positive-hover": "#343434",
  "--control-positive-press": "#484848",
  "--control-positive-surface": "#f4f4f4",
  "--control-positive-border": "#d4d4d4",
  "--tag-plum-surface": "#f1ecf7",
  "--tag-plum-ink": "#5e3d86",
  "--work-worker-running": "#207050",
  "--work-worker-waiting": "#7540af",
  "--work-pr-surface": "#f1ecf7",
  "--work-pr-ink": "#5e3d86",
  "--switch-off": "#d8d8d8",
  "--switch-thumb": "#ffffff",
  "--switch-off-hover": "#bbbbbb",
  "--switch-off-border": "#d8d8d8",
  "--switch-off-disabled": "#eeeeee",
  "--sidebar": "#f9f9f9",
  "--popover": "#ffffff",
  "--menu": "#ffffff",
  "--settings-card": "#ffffff",
  "--reply": "#ffffff",
  "--segment-track": "#eeeeee",
  "--segment-on": "#ffffff",
  "--overview-pending": "#d6d6d6",
  "--overview-done": "#30a46c",
  "--overview-waiting": "#dd9a1f",
  "--overview-running": "#3b82f6",
  "--overview-pm": "#bf8421",
  "--overview-skipped": "#bdbdbd",
  "--overview-cancelled": "#cacaca",
} as const;
export type SolidColorToken = keyof typeof SOLID_COLOR_TOKENS;

export const DARK_COLORS = {
  "--rail-ink": "#ececec",
  "--rail-ink-soft": "#b4b4b4",
  "--rail-danger": "#ff9787",
  "--rail-warn": "#e2a336",
  "--sand": "#a6a6a6",
  "--list-ink": "#ececec",
  "--list-ink-soft": "#b4b4b4",
  "--list-ink-disabled": "#989898",
  "--attention": "#70afff",
  "--list-field": "#262626",
  "--list-field-line": "#262626",
  "--row-hover": "#222222",
  "--row-selected": "#2a2a2a",
  "--row-selected-ink": "#ececec",
  "--row-selected-ink-soft": "#b4b4b4",
  "--brand-ink": "#ececec",
  "--select-line": "#ececec",
  "--background": "#212121",
  "--panel": "#2f2f2f",
  "--hover": "#353535",
  "--hover-strong": "#3b3b3b",
  "--open": "#2f2f2f",
  "--foreground": "#ececec",
  "--foreground-soft": "#b4b4b4",
  "--primary-foreground": "#171717",
  "--muted-foreground": "#b4b4b4",
  "--border": "#2c2c2c",
  "--border-strong": "#444444",
  "--border-hover": "#616161",
  "--border-focus": "#ececec",
  "--composer-line": "#2f2f2f",
  "--composer-line-focus": "#929292",
  "--disabled": "#2f2f2f",
  "--disabled-foreground": "#989898",
  "--disabled-border": "#444444",
  "--link": "#6aa7ff",
  ...DESKTOP_ACTION_COLORS,
  "--send": "#ececec",
  "--send-hover": "#d4d4d4",
  "--send-press": "#c4c4c4",
  "--send-ink": "#171717",
  "--send-disabled": "#2f2f2f",
  "--send-disabled-ink": "#989898",
  "--warn": "#332718",
  "--warn-foreground": "#ffd391",
  "--danger": "#ffae9e",
  "--danger-soft": "#353535",
  "--danger-hover": "#3b3b3b",
  "--danger-press": "#474747",
  "--success": "#69dcb5",
  "--caution": "#ffca70",
  "--slot-bg": "#2f2f2f",
  "--slot-hover": "#3b3b3b",
  "--slot-press": "#474747",
  "--slot-ink": "#ececec",
  "--slot-ink-soft": "#b4b4b4",
  "--checklist-rail": "#3a3a3a",
  "--checklist-done-text": "#b4b4b4",
  "--checklist-muted-text": "#b4b4b4",
  "--graph-paper": "#2f2f2f",
  "--graph-muted-mark": "#888888",
  "--graph-caption": "#b4b4b4",
  "--graph-action": "#444444",
  "--graph-track": "#929292",
  "--graph-edge": "#868686",
  "--graph-edge-context": "#7c7c7c",
  "--graph-edge-path": "#c3c3c3",
  "--lightbox-control": "#262626",
  "--lightbox-control-hover": "#383838",
  "--lightbox-control-press": "#454545",
  "--lightbox-control-border": "#4a4a4a",
  "--lightbox-control-ink": "#f5f5f5",
  "--lightbox-control-ink-soft": "#b5b5b5",
  "--lightbox-control-disabled-ink": "#8f8f8f",
  "--graph-done-bg": "#142c25",
  "--graph-done-ink": "#79d9b1",
  "--graph-skipped-bg": "#21242a",
  "--graph-skipped-ink": "#a3adbd",
  "--graph-running-bg": "#142c42",
  "--graph-running-ink": "#8ccbff",
  "--graph-waiting-bg": "#322719",
  "--graph-waiting-ink": "#f1bf70",
  "--graph-flagged-bg": "#372649",
  "--graph-flagged-border": "#594574",
  "--graph-flagged-ink": "#d0b2ff",
  "--graph-pm-bg": "#291e3d",
  "--graph-pm-ink": "#c8adff",
  "--graph-failed-bg": "#39221f",
  "--graph-failed-ink": "#ffa59a",
  "--graph-pending-bg": "#191c22",
  "--graph-pending-ink": "#8b95a4",
  "--graph-cancelled-bg": "#20242b",
  "--graph-cancelled-ink": "#9daaba",
  "--settings-sheet": "#252525",
  "--preferences-surface": "#212121",
  "--preferences-line": "#434343",
  "--preferences-chosen": "#2a2a2a",
  "--preferences-hover": "#303030",
  "--preferences-menu": "#2a2a2a",
  "--preferences-switch": "#3883fa",
  "--preferences-switch-press": "#2874e5",
  "--preferences-switch-off": "#707070",
  "--preferences-thumb": "#ffffff",
  "--settings-border": "#2c2c2c",
  "--settings-divider": "#323232",
  "--settings-hover": "#353535",
  "--settings-hover-strong": "#3b3b3b",
  "--settings-disabled": "#2f2f2f",
  "--control-selected": "#ececec",
  "--control-selected-hover": "#d4d4d4",
  "--control-selected-surface": "#2f2f2f",
  "--control-selected-surface-hover": "#3b3b3b",
  "--control-selected-border": "#444444",
  "--control-positive": "#ececec",
  "--control-positive-hover": "#d4d4d4",
  "--control-positive-press": "#c4c4c4",
  "--control-positive-surface": "#2f2f2f",
  "--control-positive-border": "#444444",
  "--tag-plum-surface": "#302442",
  "--tag-plum-ink": "#debaff",
  "--work-worker-running": "#89d0af",
  "--work-worker-waiting": "#c6a1fe",
  "--work-pr-surface": "#b99bea",
  "--work-pr-ink": "#341951",
  "--switch-off": "#3a3a3a",
  "--switch-thumb": "#b4b4b4",
  "--switch-off-hover": "#494949",
  "--switch-off-border": "#3a3a3a",
  "--switch-off-disabled": "#333333",
  "--sidebar": "#181818",
  "--popover": "#282828",
  "--menu": "#2f2f2f",
  "--settings-card": "#303030",
  "--reply": "#3b3b3b",
  "--segment-track": "#3b3b3b",
  "--segment-on": "#505050",
  "--overview-pending": "#646464",
  "--overview-done": "#54bc8c",
  "--overview-waiting": "#f2b75a",
  "--overview-running": "#6ca7ff",
  "--overview-pm": "#d8a150",
  "--overview-skipped": "#9b9b9b",
  "--overview-cancelled": "#808080",
} as const satisfies Record<SolidColorToken, string>;

export const THEME_CONFIG = {
  key: "agent-hub.uiTheme",
  query: "(prefers-color-scheme: dark)",
  legacy: { carbon: "dark", original: "light", bay: "light", "bay-blue": "light" },
  backgrounds: { light: SOLID_COLOR_TOKENS["--background"], dark: DARK_COLORS["--background"] },
} as const;

export interface ContrastPair {
  readonly fg: SolidColorToken;
  readonly bg: SolidColorToken;
  readonly minRatio: number;
  readonly darkMinRatio?: number;
  readonly scope: "text" | "non-text" | "status-pill";
}

export const CONTRAST_PAIRS: readonly ContrastPair[] = [
  { fg: "--foreground", bg: "--background", minRatio: 15, darkMinRatio: 13.5, scope: "text" },
  { fg: "--foreground", bg: "--hover-strong", minRatio: 14, darkMinRatio: 9.4, scope: "text" },
  { fg: "--foreground-soft", bg: "--background", minRatio: 7.0, scope: "text" },
  { fg: "--foreground-soft", bg: "--panel", minRatio: 7, darkMinRatio: 6.4, scope: "text" },
  { fg: "--link", bg: "--background", minRatio: 4.5, scope: "text" },
  { fg: "--link", bg: "--panel", minRatio: 4.5, scope: "text" },
  { fg: "--link", bg: "--hover-strong", minRatio: 4.5, scope: "text" },
  { fg: "--foreground-soft", bg: "--hover", minRatio: 4.5, scope: "text" },
  { fg: "--foreground-soft", bg: "--hover-strong", minRatio: 4.5, scope: "text" },
  { fg: "--graph-caption", bg: "--background", minRatio: 4.5, scope: "text" },
  { fg: "--foreground", bg: "--graph-action", minRatio: 4.5, scope: "text" },
  { fg: "--muted-foreground", bg: "--background", minRatio: 4.5, scope: "text" },
  { fg: "--muted-foreground", bg: "--panel", minRatio: 4.5, scope: "text" },
  { fg: "--muted-foreground", bg: "--hover", minRatio: 4.5, scope: "text" },
  { fg: "--muted-foreground", bg: "--hover-strong", minRatio: 4.5, scope: "text" },
  { fg: "--muted-foreground", bg: "--open", minRatio: 4.5, scope: "text" },
  { fg: "--muted-foreground", bg: "--disabled", minRatio: 4.5, scope: "text" },
  { fg: "--muted-foreground", bg: "--send-disabled", minRatio: 4.5, scope: "text" },
  { fg: "--send-disabled-ink", bg: "--send-disabled", minRatio: 3.0, scope: "non-text" },
  { fg: "--disabled-foreground", bg: "--disabled", minRatio: 3.0, scope: "non-text" },
  { fg: "--disabled-foreground", bg: "--background", minRatio: 3.0, scope: "non-text" },
  { fg: "--disabled-foreground", bg: "--panel", minRatio: 3.0, scope: "non-text" },
  { fg: "--disabled-foreground", bg: "--row-selected", minRatio: 3.0, scope: "non-text" },
  { fg: "--background", bg: "--disabled-foreground", minRatio: 3.0, scope: "non-text" },
  { fg: "--primary-foreground", bg: "--foreground", minRatio: 15, scope: "non-text" },
  { fg: "--list-ink-disabled", bg: "--sidebar", minRatio: 3.0, scope: "non-text" },
  { fg: "--rail-warn", bg: "--sidebar", minRatio: 3.0, scope: "non-text" },
  { fg: "--attention", bg: "--sidebar", minRatio: 3.0, scope: "non-text" },
  { fg: "--attention", bg: "--row-hover", minRatio: 3.0, scope: "non-text" },
  { fg: "--attention", bg: "--row-selected", minRatio: 3.0, scope: "non-text" },
  { fg: "--attention", bg: "--background", minRatio: 3.0, scope: "non-text" },
  { fg: "--attention", bg: "--hover-strong", minRatio: 3.0, scope: "non-text" },
  { fg: "--control-selected", bg: "--row-selected", minRatio: 3.0, scope: "non-text" },
  { fg: "--list-ink-soft", bg: "--list-field", minRatio: 4.6, scope: "text" },
  { fg: "--list-ink", bg: "--list-field", minRatio: 5.95, scope: "text" },
  { fg: "--warn-foreground", bg: "--background", minRatio: 4.5, scope: "text" },
  { fg: "--warn-foreground", bg: "--panel", minRatio: 4.5, scope: "text" },
  { fg: "--warn-foreground", bg: "--hover", minRatio: 4.5, scope: "text" },
  { fg: "--warn-foreground", bg: "--open", minRatio: 4.5, scope: "text" },
  { fg: "--warn-foreground", bg: "--send-disabled", minRatio: 4.5, scope: "text" },
  { fg: "--warn-foreground", bg: "--warn", minRatio: 4.5, scope: "status-pill" },
  { fg: "--danger", bg: "--background", minRatio: 6.4, scope: "text" },
  { fg: "--danger", bg: "--panel", minRatio: 4.5, scope: "text" },
  { fg: "--danger", bg: "--danger-soft", minRatio: 4.5, scope: "text" },
  { fg: "--danger", bg: "--danger-hover", minRatio: 4.5, scope: "text" },
  { fg: "--danger", bg: "--danger-press", minRatio: 4.5, scope: "text" },
  { fg: "--row-selected-ink", bg: "--row-selected", minRatio: 7.0, scope: "text" },
  { fg: "--row-selected-ink-soft", bg: "--row-selected", minRatio: 4.5, scope: "text" },
  { fg: "--list-ink-soft", bg: "--row-hover", minRatio: 4.5, scope: "text" },
  { fg: "--brand-ink", bg: "--background", minRatio: 7.0, scope: "text" },
  { fg: "--action-ink", bg: "--action-primary", minRatio: 4.5, scope: "text" },
  { fg: "--action-ink", bg: "--action-primary-hover", minRatio: 4.5, scope: "text" },
  { fg: "--action-ink", bg: "--action-primary-press", minRatio: 4.5, scope: "text" },
  { fg: "--action-ink", bg: "--action-danger", minRatio: 4.5, scope: "text" },
  { fg: "--action-ink", bg: "--action-danger-hover", minRatio: 4.5, scope: "text" },
  { fg: "--action-ink", bg: "--action-danger-press", minRatio: 4.5, scope: "text" },
  { fg: "--send-ink", bg: "--send", minRatio: 8.0, scope: "text" },
  { fg: "--send-ink", bg: "--send-hover", minRatio: 7.0, scope: "text" },
  { fg: "--send-ink", bg: "--send-press", minRatio: 7.0, scope: "text" },
  { fg: "--slot-ink", bg: "--slot-bg", minRatio: 7.0, scope: "text" },
  { fg: "--slot-ink-soft", bg: "--slot-bg", minRatio: 4.5, scope: "text" },
  { fg: "--graph-done-ink", bg: "--graph-done-bg", minRatio: 4.5, scope: "status-pill" },
  { fg: "--graph-skipped-ink", bg: "--graph-skipped-bg", minRatio: 4.5, scope: "status-pill" },
  { fg: "--graph-running-ink", bg: "--graph-running-bg", minRatio: 7.0, scope: "status-pill" },
  { fg: "--graph-waiting-ink", bg: "--graph-waiting-bg", minRatio: 4.5, scope: "status-pill" },
  { fg: "--graph-flagged-ink", bg: "--graph-flagged-bg", minRatio: 7.0, scope: "status-pill" },
  { fg: "--graph-pm-ink", bg: "--graph-pm-bg", minRatio: 4.5, scope: "status-pill" },
  { fg: "--graph-failed-ink", bg: "--graph-failed-bg", minRatio: 4.5, scope: "status-pill" },
  { fg: "--graph-pending-ink", bg: "--graph-pending-bg", minRatio: 4.5, scope: "status-pill" },
  { fg: "--graph-cancelled-ink", bg: "--graph-cancelled-bg", minRatio: 4.5, scope: "status-pill" },
  { fg: "--foreground", bg: "--preferences-surface", minRatio: 7, scope: "text" },
  { fg: "--muted-foreground", bg: "--preferences-menu", minRatio: 4.5, scope: "text" },
  { fg: "--foreground", bg: "--preferences-chosen", minRatio: 7, scope: "text" },
  { fg: "--preferences-switch", bg: "--preferences-surface", minRatio: 3, scope: "non-text" },
  { fg: "--preferences-thumb", bg: "--preferences-switch", minRatio: 3, scope: "non-text" },
  { fg: "--preferences-switch-off", bg: "--preferences-surface", minRatio: 3, scope: "non-text" },
  { fg: "--foreground", bg: "--settings-sheet", minRatio: 14, darkMinRatio: 11, scope: "text" },
  { fg: "--foreground", bg: "--settings-hover", minRatio: 14, darkMinRatio: 10, scope: "text" },
  { fg: "--foreground", bg: "--settings-hover-strong", minRatio: 14, darkMinRatio: 9.4, scope: "text" },
  { fg: "--foreground", bg: "--control-selected-surface", minRatio: 14, darkMinRatio: 11, scope: "text" },
  { fg: "--muted-foreground", bg: "--settings-sheet", minRatio: 4.5, scope: "text" },
  { fg: "--muted-foreground", bg: "--settings-hover", minRatio: 4.5, scope: "text" },
  { fg: "--muted-foreground", bg: "--settings-hover-strong", minRatio: 4.5, scope: "text" },
  { fg: "--disabled-foreground", bg: "--settings-sheet", minRatio: 3.0, scope: "non-text" },
  { fg: "--disabled-foreground", bg: "--settings-disabled", minRatio: 3.0, scope: "non-text" },
  { fg: "--danger", bg: "--settings-sheet", minRatio: 4.5, scope: "text" },
  { fg: "--primary-foreground", bg: "--control-selected", minRatio: 4.5, scope: "text" },
  { fg: "--primary-foreground", bg: "--control-selected-hover", minRatio: 7.0, scope: "text" },
  { fg: "--primary-foreground", bg: "--control-positive", minRatio: 4.5, scope: "text" },
  { fg: "--primary-foreground", bg: "--control-positive-hover", minRatio: 7.0, scope: "text" },
  { fg: "--primary-foreground", bg: "--control-positive-press", minRatio: 7.0, scope: "text" },
  { fg: "--control-selected", bg: "--background", minRatio: 4.5, scope: "text" },
  { fg: "--control-selected", bg: "--settings-sheet", minRatio: 4.5, scope: "text" },
  { fg: "--control-selected", bg: "--control-selected-surface", minRatio: 4.5, scope: "text" },
  { fg: "--control-selected", bg: "--control-selected-surface-hover", minRatio: 4.5, scope: "text" },
  { fg: "--control-positive-hover", bg: "--control-positive-surface", minRatio: 4.5, scope: "status-pill" },
  { fg: "--tag-plum-ink", bg: "--tag-plum-surface", minRatio: 4.5, scope: "status-pill" },
  { fg: "--work-pr-ink", bg: "--work-pr-surface", minRatio: 4.5, scope: "status-pill" },
  { fg: "--work-worker-running", bg: "--hover-strong", minRatio: 3, scope: "non-text" },
  { fg: "--work-worker-waiting", bg: "--hover-strong", minRatio: 3, scope: "non-text" },
  { fg: "--control-positive", bg: "--background", minRatio: 4.5, scope: "non-text" },
  { fg: "--lightbox-control-ink", bg: "--lightbox-control", minRatio: 7.0, scope: "text" },
  { fg: "--lightbox-control-ink", bg: "--lightbox-control-hover", minRatio: 7.0, scope: "text" },
  { fg: "--lightbox-control-ink", bg: "--lightbox-control-press", minRatio: 7.0, scope: "text" },
  { fg: "--lightbox-control-ink-soft", bg: "--lightbox-control", minRatio: 4.5, scope: "text" },
  { fg: "--lightbox-control-disabled-ink", bg: "--lightbox-control", minRatio: 4.5, scope: "text" },
];

export const WORK_STATUS_ICON_COLORS = {
  done: {
    fill: SOLID_COLOR_TOKENS["--graph-done-bg"],
    stroke: "#34785c",
    mark: SOLID_COLOR_TOKENS["--graph-done-ink"],
  },
  skipped: {
    fill: "#f2f2f2",
    stroke: "#b3b3b3",
    mark: "#6b6b6b",
  },
  running: {
    fill: SOLID_COLOR_TOKENS["--graph-running-bg"],
    stroke: "#2e629e",
    mark: "#2e629e",
  },
  waiting: {
    fill: SOLID_COLOR_TOKENS["--graph-waiting-bg"],
    stroke: "#c4861f",
    mark: SOLID_COLOR_TOKENS["--graph-waiting-ink"],
  },
  flagged: {
    fill: SOLID_COLOR_TOKENS["--graph-flagged-bg"],
    stroke: SOLID_COLOR_TOKENS["--graph-flagged-ink"],
    mark: SOLID_COLOR_TOKENS["--graph-flagged-ink"],
  },
  waiting_pm: {
    fill: SOLID_COLOR_TOKENS["--graph-pm-bg"],
    stroke: "#9b86bd",
    mark: SOLID_COLOR_TOKENS["--graph-pm-ink"],
  },
  failed: {
    fill: SOLID_COLOR_TOKENS["--graph-failed-bg"],
    stroke: SOLID_COLOR_TOKENS["--danger"],
    mark: SOLID_COLOR_TOKENS["--danger"],
  },
  pending: {
    fill: "#ffffff",
    stroke: "#b8b8b8",
  },
  cancelled: {
    fill: "#ffffff",
    stroke: "#b8b8b8",
    mark: "#8c8c8c",
  },
} as const;

export const FORBIDDEN_SCARLET_HEXES = [
  "d92d20",
  "feeeec",
  "dc2626",
  "ef4444",
  "b91c1c",
  "f43f5e",
  "e11d48",
  "ff0000",
  "f00",
  "c4281c",
  "e02424",
  "ff3b30",
] as const;

export interface OpticalAlphaEntry {
  readonly id:
    | "elevation-shadows"
    | "modal-drawer-scrim"
    | "scroll-mask-and-scrollbar"
    | "transient-visibility";
  readonly kind: "shadow" | "scrim" | "mask-and-scrollbar" | "transient-visibility";
  readonly cssTargets: readonly { readonly selector: string; readonly properties: readonly string[] }[];
  readonly tsxTargets: readonly { readonly file: string; readonly tokens: readonly string[] }[];
  readonly rationale: string;
}

// Exhaustive allowlist of optical-only alpha/opacity infrastructure; all other transparency fails ui-contract.test.ts.
export const OPTICAL_ALPHA_ALLOWLIST: readonly OpticalAlphaEntry[] = [
  {
    id: "elevation-shadows",
    kind: "shadow",
    cssTargets: [
      {
        selector: ":root",
        properties: [
          "--shadow-selected",
          "--shadow-overlay",
          "--shadow-overlay-lift",
          "--shadow-dialog",
          "--shadow-lightbox",
        ],
      },
      {
        selector: '&[data-ui-theme="dark"]',
        properties: ["--shadow-overlay-lift", "--shadow-selected"],
      },
    ],
    tsxTargets: [
      { file: "src/web/ui/drawer.tsx", tokens: ["shadow-[0_-8px_32px_-8px_rgb(28_25_23_/_0.24)]"] },
    ],
    rationale: "Optical depth shadows only; never element fills or state dimming.",
  },
  {
    id: "modal-drawer-scrim",
    kind: "scrim",
    cssTargets: [
      {
        selector: ".drawer-scrim::before",
        properties: ["background-color"],
      },
    ],
    tsxTargets: [
      { file: "src/web/ui/dialog.tsx", tokens: ["bg-[rgb(28_25_23_/_0.3)]", "bg-[rgb(28_25_23_/_0.46)]", "dark:bg-[rgb(0_0_0_/_0.58)]", "bg-[rgb(20_17_15_/_0.82)]"] },
      { file: "src/web/ui/drawer.tsx", tokens: ["bg-[rgb(28_25_23_/_0.3)]"] },
    ],
    rationale: "46% light-theme and 58% dark-theme scrims separate Settings from the workbench; 30% for confirmations and mobile drawers, 82% for the Image Lightbox.",
  },
  {
    id: "scroll-mask-and-scrollbar",
    kind: "mask-and-scrollbar",
    cssTargets: [
      {
        selector: ".page-fade",
        properties: ["mask-image", "-webkit-mask-image"],
      },
      {
        selector: ".dialog-body-fade",
        properties: ["mask-image", "-webkit-mask-image"],
      },
      {
        selector: ".brief-clamp",
        properties: ["mask-image", "-webkit-mask-image"],
      },
      {
        selector: ".status-shimmer-mask",
        properties: ["mask-image", "-webkit-mask-image"],
      },
      {
        selector: "[data-scrolling]",
        properties: ["scrollbar-color"],
      },
      {
        selector: "::-webkit-scrollbar-thumb",
        properties: ["background"],
      },
    ],
    tsxTargets: [],
    rationale: "Edge fade masks, shimmer mask, and auto-hiding scrollbar thumb while scrolling.",
  },
  {
    id: "transient-visibility",
    kind: "transient-visibility",
    cssTargets: [
      {
        selector: "@keyframes",
        properties: ["opacity"],
      },
      {
        selector: ".hourglass-pour",
        properties: ["opacity"],
      },
      {
        selector: ".hourglass-trickle",
        properties: ["opacity"],
      },
      {
        selector: ".side-chat-trigger-label",
        properties: ["opacity"],
      },
    ],
    tsxTargets: [
      { file: "src/web/components/ConnectingTerminalInput.tsx", tokens: ["opacity-0"] },
    ],
    rationale: "Binary 0-to-1 visibility toggles and compositor enter keyframes only; never resting intermediate opacity.",
  },
];
