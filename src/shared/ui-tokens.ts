export const UI_THEMES = ["original", "bay", "carbon"] as const;
export type UiTheme = (typeof UI_THEMES)[number];
export const DEFAULT_UI_THEME: UiTheme = "original";
export const UI_THEME_LABELS: Readonly<Record<UiTheme, string>> = { original: "Original", bay: "Bay Blue", carbon: "Carbon" };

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
  sm: 16,
  md: 17.5,
  lg: 19,
  xl: 20.5,
};

export const TYPE_SCALE_REM = {
  xs: 0.75,
  caption: 0.6875,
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
    | "shell-wood-frame-inset"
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
    description: "40px native top bar matching macOS traffic lights (webTopBarHeight = 40), its 28px Router field, and 22px nested send cap.",
    examples: ["--topbar-height: 40px", ".topbar-router", ".topbar-router [data-topbar-send]"],
  },
  {
    id: "shell-wood-frame-inset",
    description: "Optical wood frame inset (6px) and column seam gap (4px).",
    examples: ["--frame-inset: 6px", "--shell-gap: 4px"],
  },
  {
    id: "pane-resize-handle",
    description: "Zero-width optical drag handle hitbox, bar, and grip dots between shell columns.",
    examples: ['.pane-handle[data-seam="joint"]', "6px", "-3px", "11px", "32px"],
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

export const FONT_WEIGHTS = [400, 500, 600, 700, 900] as const;

export const ALLOWED_LINE_HEIGHTS = {
  tight: "1rem",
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
    tier: "minor",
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
  ui: '"Lato", -apple-system, BlinkMacSystemFont, "SF Pro Text", "Helvetica Neue", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif',
  code: '"SF Mono", ui-monospace, Menlo, Consolas, "PingFang SC", "Microsoft YaHei", monospace',
} as const;

export const RADII_PX = {
  xs: 4,
  sm: 8,
  panel: 12,
} as const;

export const CONCENTRIC_RADIUS_TOLERANCE_PX = 2;

export const ALLOWED_TAILWIND_RADII = [
  "rounded-xs",
  "rounded-sm",
  "rounded-t-sm",
  "rounded-panel",
  "rounded-t-panel",
  "rounded-b-panel",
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
  switchTrack: 1.5,
  rowStandard: 2,
  rowComfortableMin: 2.5,
} as const;

export const ICON_SIZE_REM = {
  micro: 0.75,
  standard: 1,
  rail: 1.25,
  hero: 2,
} as const;

export const AVATAR_SIZE_REM = {
  xs: 1,
  sm: 1.5,
  md: 2,
  lg: 2.75,
} as const;

export const STROKE_PX = {
  hairline: 1,
  focusRing: 2,
  dropZoneDashed: 2,
  dotHalo: 2,
} as const;

export const SHELL_GEOMETRY_PX = {
  topbarHeight: 40,
  frameInset: 6,
  shellGap: 4,
} as const;

export const MOTION_MS = {
  press: 120,
  enter: 120,
  surface: 160,
  hop: 520,
  pour: 700,
  hopCycle: 1800,
  bell: 3200,
  thinking: 3240,
} as const;

export const MOTION_EASING = {
  standard: "cubic-bezier(0.4, 0, 0.2, 1)",
  decelerate: "cubic-bezier(0.2, 0.9, 0.3, 1)",
  spring: "cubic-bezier(0.3, 1.5, 0.6, 1)",
} as const;

// Solid opaque semantic tokens declared on :root in src/web/styles.css.
export const SOLID_COLOR_TOKENS = {
  "--wood-top": "#5f3302",
  "--wood-bottom": "#542d00",
  "--rings-top": "#774511",
  "--rings-bottom": "#6f3d05",
  "--rail-ink": "#fcf2e5",
  "--rail-ink-soft": "#c5b099",
  "--rail-danger": "#fe9aa2",
  "--rail-warn": "#f2b966",
  "--sand": "#e6c99a",
  "--list-ink": "#fdf6ec",
  "--list-ink-soft": "#eed8c0",
  "--list-ink-disabled": "#c5aa8d",
  "--list-tile-muted": "#d5ccc0",
  "--list-reply": "#9cc3ee",
  "--list-field": "#7d4c1c",
  "--list-field-line": "#9a6a3c",
  "--row-selected": "#fffaf2",
  "--row-selected-ink": "#24140a",
  "--row-selected-ink-soft": "#7e6550",
  "--row-selected-ask": "#b86e00",
  "--brand-ink": "#4a2e00",
  "--select-line": "#e0b03c",
  "--background": "#ffffff",
  "--panel": "#f7f4ed",
  "--hover": "#f6f2e9",
  "--hover-strong": "#efe9df",
  "--open": "#fff6d6",
  "--foreground": "#1c1917",
  "--foreground-soft": "#59514a",
  "--primary-foreground": "#ffffff",
  "--muted-foreground": "#6f6862",
  "--border": "#e7e1d7",
  "--border-strong": "#d5ccc0",
  "--border-hover": "#c7bcb0",
  "--border-focus": "#4a4038",
  "--composer-line": "#dfd9d2",
  "--composer-line-focus": "#b1a9a1",
  "--disabled": "#f3efe6",
  "--disabled-foreground": "#827a72",
  "--disabled-border": "#dfd8ce",
  "--link": "#2563eb",
  "--send": "#fcd882",
  "--send-hover": "#f4cc6b",
  "--send-press": "#ebc25a",
  "--send-ink": "#443302",
  "--send-disabled": "#f3efe6",
  "--send-disabled-ink": "#827a72",
  "--warn": "#fff4e0",
  "--warn-foreground": "#8a4b00",
  "--danger": "#9c3b2e",
  "--danger-soft": "#f6ebe7",
  "--danger-hover": "#efddd6",
  "--danger-press": "#e8d0c7",
  "--danger-line": "#e3c6be",
  "--success": "#15803d",
  "--caution": "#dba10b",
  "--slot-bg": "#ffefb5",
  "--slot-hover": "#ffe79c",
  "--slot-press": "#ffe28a",
  "--slot-ink": "#4a2e00",
  "--slot-ink-soft": "#6e4a00",
  "--slot-line": "#dcc07f",
  "--checklist-rail": "#ddd6cc",
  "--checklist-done-text": "#59514a",
  "--checklist-muted-text": "#736b63",
  "--graph-paper": "#f8f8f8",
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
  "--settings-sheet": "#f8f8f8",
  "--settings-border": "#e0e0e0",
  "--settings-border-hover": "#c4c4c4",
  "--settings-divider": "#ececec",
  "--settings-tile-preview": "#f3f3f3",
  "--settings-tile-divider": "#eaeaea",
  "--settings-hover": "#f2f2f2",
  "--settings-hover-strong": "#ebebeb",
  "--settings-disabled": "#f0f0f0",
  "--control-selected": "#2e629e",
  "--control-selected-hover": "#255184",
  "--control-selected-surface": "#eaf4fc",
  "--control-selected-surface-hover": "#dcebf8",
  "--control-selected-border": "#cfe3f4",
  "--control-positive": "#34785c",
  "--control-positive-hover": "#2a634c",
  "--control-positive-press": "#22523e",
  "--control-positive-surface": "#e6f2ec",
  "--control-positive-border": "#c3dfd0",
  "--tag-plum-surface": "#f1ecf7",
  "--tag-plum-ink": "#5e3d86",
  "--topbar-field": "#76481a",
  "--topbar-field-hover": "#80521f",
  "--topbar-field-line": "#946538",
  "--topbar-field-line-hover": "#a87a4a",
  "--topbar-focus-ring": "#e6c99a",
  "--switch-off": "#d4d4d4",
  "--switch-off-hover": "#c4c4c4",
  "--switch-off-border": "#bdbdbd",
  "--switch-off-disabled": "#eaeaea",
} as const;
export type SolidColorToken = keyof typeof SOLID_COLOR_TOKENS;

export const CARBON_COLORS = {
  "--decision-surface": "#141618",
  "--graph-card": "#121920",
  "--overview-pending": "#49535f",
  "--overview-done": "#45967f",
  "--overview-waiting": "#d8a150",
  "--composer-surface": "#14181d",
  "--composer-side": "#1a1d23",
  "--stop-surface": "#24394c",
  "--stop-ink": "#a5d8ff",
  "--send": "#a4d8ff",
  "--send-ink": "#102437",
  "--send-hover": "#c0e5ff",
  "--send-press": "#7fc1f4",
  "--pinned-surface": "#191c23",
  "--settings-card": "#131418",
  "--settings-detail-card": "#191a1f",
  "--settings-active": "#213040",
  "--settings-action": "#1d364d",
  "--settings-action-hover": "#294966",
  "--settings-action-press": "#213e56",
  "--settings-action-ink": "#b5dfff",
  "--router-count": "#ffcd75",
  "--router-count-ink": "#261b08",
  "--wood-top": "#020304",
  "--wood-bottom": "#020304",
  "--rings-top": "#111114",
  "--rings-bottom": "#111114",
  "--groove-dark": "#292a30",
  "--rail-ink": "#c4cfdb",
  "--rail-ink-soft": "#a1afbe",
  "--rail-hover": "#12171c",
  "--rail-selected": "#192b3b",
  "--rail-selected-strong": "#1a293a",
  "--rail-shade": "#828d9b",
  "--rail-drag": "#b5dfff",
  "--sand": "#ffd78a",
  "--list-ink": "#cbd3dd",
  "--list-ink-soft": "#98a3b1",
  "--list-ink-disabled": "#929daa",
  "--list-tile-muted": "#b2bccb",
  "--list-reply": "#afe3ff",
  "--list-hover": "#1a1c21",
  "--list-field": "#171b20",
  "--list-field-line": "#171b20",
  "--row-selected": "#191c23",
  "--row-selected-ink": "#a8d9ff",
  "--row-selected-ink-soft": "#a8c8e0",
  "--row-selected-ask": "#ffc775",
  "--brand-ink": "#9aceff",
  "--select-line": "#8ccbff",
  "--background": "#070708",
  "--panel": "#111114",
  "--hover": "#1e2128",
  "--hover-strong": "#242831",
  "--open": "#1a2430",
  "--foreground": "#fafbff",
  "--foreground-soft": "#c3c9d4",
  "--muted-foreground": "#a2adbf",
  "--primary-foreground": "#09131c",
  "--link": "#8ccbff",
  "--border": "#252a31",
  "--border-strong": "#303740",
  "--border-hover": "#667386",
  "--border-focus": "#92cdff",
  "--composer-line": "#303942",
  "--composer-line-focus": "#53789a",
  "--disabled": "#21242b",
  "--disabled-foreground": "#919bad",
  "--disabled-border": "#343a45",
  "--send-disabled": "#232930",
  "--send-disabled-ink": "#8794a1",
  "--slot-bg": "#22394e",
  "--slot-hover": "#2c4964",
  "--slot-press": "#365875",
  "--slot-ink": "#b2ddff",
  "--slot-ink-soft": "#a1cff7",
  "--slot-line": "#385d81",
  "--checklist-rail": "#404854",
  "--checklist-done-text": "#cad2de",
  "--checklist-muted-text": "#a6b1bf",
  "--list-border": "#30343d",
  "--list-border-strong": "#444c58",
  "--list-slot-bg": "#191e24",
  "--list-slot-hover": "#293340",
  "--list-slot-press": "#354050",
  "--list-slot-line": "#191e24",
  "--row-selected-hover": "#232a35",
  "--frame-line": "#292d36",
  "--warn": "#332718",
  "--warn-foreground": "#ffd391",
  "--danger": "#ffae9e",
  "--danger-soft": "#391f20",
  "--danger-hover": "#462729",
  "--danger-press": "#542f30",
  "--danger-line": "#78443c",
  "--success": "#69dcb5",
  "--caution": "#ffca70",
  "--graph-paper": "#121416",
  "--graph-flagged-border": "#594574",
  "--settings-sheet": "#070708",
  "--settings-border": "#30343c",
  "--settings-border-hover": "#536072",
  "--settings-divider": "#292d35",
  "--settings-tile-preview": "#1b1f26",
  "--settings-tile-divider": "#343942",
  "--settings-hover": "#20232b",
  "--settings-hover-strong": "#252933",
  "--settings-disabled": "#191c22",
  "--control-selected": "#abdaff",
  "--control-selected-hover": "#c9e6ff",
  "--control-selected-surface": "#18293b",
  "--control-selected-surface-hover": "#223e57",
  "--control-selected-border": "#42617e",
  "--control-positive": "#5fd4a8",
  "--control-positive-hover": "#91e4c5",
  "--control-positive-press": "#96eccb",
  "--control-positive-surface": "#16352e",
  "--control-positive-border": "#316558",
  "--tag-plum-surface": "#302442",
  "--tag-plum-ink": "#debaff",
  "--topbar-field": "#111418",
  "--topbar-field-hover": "#191e24",
  "--topbar-field-line": "#111418",
  "--topbar-field-line-hover": "#191e24",
  "--topbar-focus-ring": "#8ccbff",
  "--switch-off": "#505763",
  "--switch-off-hover": "#697380",
  "--switch-off-border": "#778496",
  "--switch-off-disabled": "#323640",
  "--graph-done-bg": "#142c25",
  "--graph-done-ink": "#79d9b1",
  "--graph-skipped-bg": "#21242a",
  "--graph-skipped-ink": "#a3adbd",
  "--graph-running-bg": "#142c42",
  "--graph-running-ink": "#8ccbff",
  "--graph-waiting-bg": "#322719",
  "--graph-waiting-ink": "#f1bf70",
  "--graph-flagged-bg": "#372649",
  "--graph-flagged-ink": "#d0b2ff",
  "--graph-pm-bg": "#291e3d",
  "--graph-pm-ink": "#c8adff",
  "--graph-failed-bg": "#39221f",
  "--graph-failed-ink": "#ffa59a",
  "--graph-pending-bg": "#191c22",
  "--graph-pending-ink": "#8b95a4",
  "--graph-cancelled-bg": "#20242b",
  "--graph-cancelled-ink": "#9daaba",
} as const;

export const BAY_BLUE_COLORS = {
  "--wood-top": "#102e50",
  "--wood-bottom": "#102e50",
  "--rings-top": "#155c90",
  "--rings-bottom": "#155c90",
  "--groove-dark": "#397199",
  "--topbar-field": "#294966",
  "--topbar-field-hover": "#345777",
  "--topbar-field-line": "#486987",
  "--topbar-field-line-hover": "#719aba",
  "--topbar-focus-ring": "#85c6ff",
  "--rail-ink": "#f5fbff",
  "--rail-ink-soft": "#b7d0e5",
  "--rail-hover": "#234666",
  "--rail-selected": "#305a80",
  "--rail-selected-strong": "#3e7098",
  "--rail-shade": "#7595b4",
  "--rail-drag": "#b6d9fa",
  "--sand": "#a4d6fa",
  "--list-ink": "#ffffff",
  "--list-ink-soft": "#d1e9fc",
  "--list-ink-disabled": "#acc9df",
  "--list-tile-muted": "#bdd5e8",
  "--list-reply": "#9be4ff",
  "--list-hover": "#276e9f",
  "--list-field": "#345e80",
  "--list-field-line": "#6294b8",
  "--row-selected": "#d9efff",
  "--row-selected-ink": "#0d3051",
  "--row-selected-ink-soft": "#375c79",
  "--brand-ink": "#174778",
  "--select-line": "#69a9da",
  "--background": "#fcfdff",
  "--panel": "#edf4fa",
  "--hover": "#ecf4fb",
  "--hover-strong": "#deeaf5",
  "--open": "#e1f1ff",
  "--foreground": "#08192b",
  "--foreground-soft": "#3f5368",
  "--muted-foreground": "#556a80",
  "--border": "#dce6ef",
  "--border-strong": "#c2d2e2",
  "--border-hover": "#a6bdd3",
  "--border-focus": "#276590",
  "--composer-line": "#cedcea",
  "--composer-line-focus": "#86b3da",
  "--disabled": "#edf2f7",
  "--disabled-foreground": "#687d90",
  "--disabled-border": "#d9e3ec",
  "--send-disabled": "#edf2f7",
  "--send-disabled-ink": "#687d90",
  "--slot-bg": "#d8edff",
  "--slot-hover": "#c7e6ff",
  "--slot-press": "#afdbff",
  "--slot-ink": "#123f67",
  "--slot-ink-soft": "#376081",
  "--slot-line": "#a1c9eb",
  "--checklist-rail": "#d1dfeb",
  "--checklist-done-text": "#3f5368",
  "--checklist-muted-text": "#556a80",
  "--list-border": "#396f98",
  "--list-border-strong": "#5687aa",
  "--list-slot-bg": "#2c668f",
  "--list-slot-hover": "#3978a3",
  "--list-slot-press": "#225a82",
  "--list-slot-line": "#5484a6",
  "--row-selected-hover": "#c6e6ff",
  "--frame-line": "#315272",
} as const;

export interface ContrastPair {
  readonly fg: SolidColorToken;
  readonly bg: SolidColorToken;
  readonly minRatio: number;
  readonly scope: "text" | "non-text" | "status-pill";
}

export const CONTRAST_PAIRS: readonly ContrastPair[] = [
  { fg: "--foreground", bg: "--background", minRatio: 15, scope: "text" },
  { fg: "--foreground", bg: "--hover-strong", minRatio: 14, scope: "text" },
  { fg: "--foreground-soft", bg: "--background", minRatio: 7.0, scope: "text" },
  { fg: "--foreground-soft", bg: "--panel", minRatio: 7.0, scope: "text" },
  { fg: "--foreground-soft", bg: "--hover", minRatio: 4.5, scope: "text" },
  { fg: "--foreground-soft", bg: "--hover-strong", minRatio: 4.5, scope: "text" },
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
  { fg: "--list-ink-disabled", bg: "--rings-top", minRatio: 3.0, scope: "non-text" },
  { fg: "--list-tile-muted", bg: "--rings-top", minRatio: 4.0, scope: "non-text" },
  { fg: "--rail-warn", bg: "--rings-top", minRatio: 3.0, scope: "non-text" },
  { fg: "--list-reply", bg: "--rings-top", minRatio: 3.0, scope: "non-text" },
  { fg: "--row-selected-ask", bg: "--row-selected", minRatio: 3.0, scope: "non-text" },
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
  { fg: "--brand-ink", bg: "--background", minRatio: 7.0, scope: "text" },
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
  { fg: "--foreground", bg: "--settings-sheet", minRatio: 14, scope: "text" },
  { fg: "--foreground", bg: "--settings-hover", minRatio: 14, scope: "text" },
  { fg: "--foreground", bg: "--settings-hover-strong", minRatio: 14, scope: "text" },
  { fg: "--foreground", bg: "--settings-tile-preview", minRatio: 14, scope: "text" },
  { fg: "--foreground", bg: "--control-selected-surface", minRatio: 14, scope: "text" },
  { fg: "--muted-foreground", bg: "--settings-sheet", minRatio: 4.5, scope: "text" },
  { fg: "--muted-foreground", bg: "--settings-hover", minRatio: 4.5, scope: "text" },
  { fg: "--muted-foreground", bg: "--settings-hover-strong", minRatio: 4.5, scope: "text" },
  { fg: "--muted-foreground", bg: "--settings-tile-preview", minRatio: 4.5, scope: "status-pill" },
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
  { fg: "--list-ink-soft", bg: "--topbar-field", minRatio: 4.5, scope: "text" },
  { fg: "--rail-ink", bg: "--topbar-field", minRatio: 4.5, scope: "text" },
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
    stroke: SOLID_COLOR_TOKENS["--control-positive"],
    mark: SOLID_COLOR_TOKENS["--graph-done-ink"],
  },
  skipped: {
    fill: "#f2f2f2",
    stroke: "#b3b3b3",
    mark: "#6b6b6b",
  },
  running: {
    fill: SOLID_COLOR_TOKENS["--graph-running-bg"],
    stroke: SOLID_COLOR_TOKENS["--control-selected"],
    mark: SOLID_COLOR_TOKENS["--control-selected"],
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

export const GRAPH_EDGE_COLORS = {
  cancelled: "#d4d4d4",
  unsatisfied: "#a3a3a3",
  active: "#6b6b6b",
  completed: "#cccccc",
  neutral: "#cccccc",
  causal: "#454545",
  nonCausal: "#e2e2e2",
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
    | "wood-surface-overlays"
    | "elevation-shadows"
    | "modal-drawer-scrim"
    | "scroll-mask-and-scrollbar"
    | "transient-visibility";
  readonly kind: "wood-overlay" | "shadow" | "scrim" | "mask-and-scrollbar" | "transient-visibility";
  readonly cssTargets: readonly { readonly selector: string; readonly properties: readonly string[] }[];
  readonly tsxTargets: readonly { readonly file: string; readonly tokens: readonly string[] }[];
  readonly rationale: string;
}

// Exhaustive allowlist of optical-only alpha/opacity infrastructure; all other transparency fails ui-contract.test.ts.
export const OPTICAL_ALPHA_ALLOWLIST: readonly OpticalAlphaEntry[] = [
  {
    id: "wood-surface-overlays",
    kind: "wood-overlay",
    cssTargets: [
      {
        selector: ":root",
        properties: [
          "--groove-dark",
          "--groove-light",
          "--rail-hover",
          "--rail-selected",
          "--rail-selected-strong",
          "--rail-shade",
          "--rail-drag",
          "--list-hover",
        ],
      },
      {
        selector: ".on-frame",
        properties: ["--groove-dark", "--groove-light"],
      },
      {
        selector: ".wood-rings",
        properties: ["--border", "--border-strong", "--slot-bg", "--slot-hover", "--slot-press", "--slot-line"],
      },
      {
        selector: "@utility row-selected",
        properties: ["--list-hover"],
      },
    ],
    tsxTargets: [],
    rationale: "Textured wood surfaces use translucent tinting with lightest-pixel contrast verified in palette.test.ts.",
  },
  {
    id: "elevation-shadows",
    kind: "shadow",
    cssTargets: [
      {
        selector: ":root",
        properties: [
          "--inlay-shadow",
          "--shadow-tile",
          "--shadow-overlay",
          "--shadow-dialog",
          "--shadow-composer",
          "--shadow-composer-focus",
          "--shadow-lightbox",
        ],
      },
      {
        selector: '&[data-ui-theme="bay"]',
        properties: ["--shadow-tile", "--shadow-composer", "--shadow-composer-focus"],
      },
      {
        selector: ".shell-list::after",
        properties: ["background"],
      },
      {
        selector: ".info-avatar-pen",
        properties: ["box-shadow"],
      },
    ],
    tsxTargets: [
      { file: "src/web/ui/drawer.tsx", tokens: ["shadow-[0_-8px_32px_-8px_rgb(28_25_23_/_0.24)]"] },
      { file: "src/web/ui/switch.tsx", tokens: ["shadow-[0_1px_2px_rgb(28_25_23_/_0.24)]"] },
    ],
    rationale: "Optical depth shadows and inlaid column shade only; never element fills or state dimming.",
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
      { file: "src/web/ui/dialog.tsx", tokens: ["bg-[rgb(28_25_23_/_0.3)]", "bg-[rgb(20_17_15_/_0.82)]"] },
      { file: "src/web/ui/drawer.tsx", tokens: ["bg-[rgb(28_25_23_/_0.3)]"] },
    ],
    rationale: "30% warm dark scrim for lightweight confirmation modals and mobile drawers, and the 82% deep scrim behind the Image Lightbox.",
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
        selector: ".shell-list::after",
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
