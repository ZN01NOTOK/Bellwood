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
  minor: 0.84375,
  body: 0.9375,
  title: 1,
} as const;
export type TypeTier = keyof typeof TYPE_SCALE_REM;

export const FONT_WEIGHTS = [400, 500, 600] as const;

export const FONT_STACKS = {
  ui: '"Lato", -apple-system, BlinkMacSystemFont, "SF Pro Text", "Helvetica Neue", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif',
  code: '"SF Mono", ui-monospace, Menlo, Consolas, "PingFang SC", "Microsoft YaHei", monospace',
} as const;

export const RADII_PX = {
  xs: 4,
  sm: 8,
  tile: 11,
  panel: 12,
} as const;

export const ALLOWED_TAILWIND_RADII = [
  "rounded-xs",
  "rounded-sm",
  "rounded-t-sm",
  "rounded-tile",
  "rounded-full",
  "rounded-none",
] as const;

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
  "--row-selected": "#fffaf2",
  "--row-selected-ink": "#24140a",
  "--row-selected-ink-soft": "#7e6550",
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
  "--graph-paper": "#f8f6f2",
  "--graph-paper-bar": "#f3efe8",
  "--graph-done-bg": "#eef5f0",
  "--graph-done-ink": "#2e7d4f",
  "--graph-skipped-bg": "#efeae2",
  "--graph-skipped-ink": "#5c534b",
  "--graph-running-bg": "#f0ebe3",
  "--graph-running-ink": "#3f3125",
  "--graph-waiting-bg": "#fff4e0",
  "--graph-waiting-ink": "#8a4b00",
  "--graph-flagged-bg": "#eaf2f7",
  "--graph-flagged-border": "#b2cad9",
  "--graph-flagged-ink": "#214055",
  "--graph-pm-bg": "#f2ede5",
  "--graph-pm-ink": "#544b43",
  "--graph-failed-bg": "#faf0eb",
  "--graph-failed-ink": "#a83e1f",
  "--graph-pending-bg": "#efeae2",
  "--graph-pending-ink": "#5c534b",
  "--graph-cancelled-bg": "#efeae2",
  "--graph-cancelled-ink": "#5c534b",
} as const;
export type SolidColorToken = keyof typeof SOLID_COLOR_TOKENS;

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
];

export const WORK_STATUS_ICON_COLORS = {
  done: {
    fill: SOLID_COLOR_TOKENS["--graph-done-bg"],
    stroke: "#4c8260",
    mark: SOLID_COLOR_TOKENS["--graph-done-ink"],
  },
  skipped: {
    fill: "#f5f2ec",
    stroke: "#bdb4a6",
    mark: SOLID_COLOR_TOKENS["--graph-skipped-ink"],
  },
  running: {
    stroke: SOLID_COLOR_TOKENS["--graph-running-ink"],
    fill: SOLID_COLOR_TOKENS["--graph-running-ink"],
  },
  waiting: {
    fill: SOLID_COLOR_TOKENS["--graph-waiting-bg"],
    stroke: SOLID_COLOR_TOKENS["--graph-waiting-ink"],
  },
  flagged: {
    pole: SOLID_COLOR_TOKENS["--graph-flagged-ink"],
    fill: "#b6cfe0",
    stroke: SOLID_COLOR_TOKENS["--graph-flagged-ink"],
  },
  waiting_pm: {
    fill: SOLID_COLOR_TOKENS["--graph-pm-bg"],
    stroke: "#7a7066",
    mark: SOLID_COLOR_TOKENS["--graph-pm-ink"],
  },
  failed: {
    fill: SOLID_COLOR_TOKENS["--graph-failed-bg"],
    stroke: "#be4a28",
    mark: SOLID_COLOR_TOKENS["--graph-failed-ink"],
  },
  pending: {
    stroke: "#c7bfb4",
  },
  cancelled: {
    stroke: "#b5ada3",
    mark: "#b5ada3",
  },
} as const;

export const GRAPH_EDGE_COLORS = {
  cancelled: "#d4ccc1",
  unsatisfied: "#aba094",
  active: "#726458",
  completed: "#cfc7bc",
  neutral: "#cfc7bc",
  causal: "#524234",
  nonCausal: "#e2dcd3",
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
          "--topbar-field",
          "--topbar-field-hover",
          "--topbar-field-line",
          "--topbar-field-line-hover",
          "--topbar-focus-ring",
          "--groove-dark",
          "--groove-light",
          "--rail-hover",
          "--rail-selected",
          "--rail-selected-strong",
          "--rail-shade",
          "--rail-drag",
          "--list-hover",
          "--list-field",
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
        ],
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
      { file: "src/web/ui/dialog.tsx", tokens: ["bg-[rgb(28_25_23_/_0.3)]"] },
      { file: "src/web/ui/drawer.tsx", tokens: ["bg-[rgb(28_25_23_/_0.3)]"] },
    ],
    rationale: "30% warm dark scrim solely for lightweight confirmation modals and mobile drawers.",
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
