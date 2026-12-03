export const SCROLLBAR_IDLE_HIDE_MS = 900;
export const LOAD_OLDER_DISTANCE_PX = 40;
export const NEAR_BOTTOM_DISTANCE_PX = 80;
export const SCROLL_ROUNDING_PX = 1;
export const LAYOUT_CACHE_PER_ARRAY_MAX = 64;
export const DECISION_DRAFTS_MAX = 200;

export const COMPOSER_MAX_HEIGHT_PX = 180;
export const COMPOSER_SINGLE_ROW_SLACK_PX = 4;
export const COMPOSER_WRAP_PROBE_CHARS = 512;
export const HEADER_ICON = { className: "size-3.5", strokeWidth: 1.75 } as const;
export const HEADER_TOOL_CLASS = "h-7 shrink-0 text-muted-foreground hover:text-foreground pointer-coarse:h-8";
export const SECOND_TICK_MS = 1_000;
export const MINUTE_TICK_MS = 60_000;
// Usage re-reads the daemon snapshot this often only while a vendor probe is in flight.
export const QUOTA_REFRESHING_POLL_MS = 1_000;

// Workbench column widths are rem so they follow the interface scale.
export const SHELL_RAIL_REM = 4.5;
export const SHELL_LIST_REM = { min: 11.5, default: 16.5, max: 25 } as const;
export const SHELL_PANEL_REM = { min: 18, default: 28, max: 50 } as const;
export const SHELL_CHAT_MIN_REM = 20;
export const SHELL_EXPANDED_GRAPH_CHAT_REM = { min: 18, default: 22, max: 40 } as const;
// The frame's 6px inset around the panels and the 4px gap before the side panel, in px like every line; the list and the
// conversation sheet join with no gap. styles.css keeps the same values in --frame-inset and --shell-gap.
export const SHELL_FRAME_PX = 6;
export const SHELL_GAP_PX = 4;
// Native macOS and Windows desktop minimum window bounds for Default scale; runtime sync updates width per active scale.
export const DESKTOP_WINDOW_MIN_PX = { width: 960, height: 560 } as const;
// Margin rounded up to a 4px grid so 125% to 250% DPI scaling never truncates a native window below the 4-column floor.
export const DESKTOP_WINDOW_DPI_MARGIN_PX = 2;

// One month is about 300 finished Workers plus their graphs; 8 pages of COMPLETED_WORK_PAGE_SIZE (50) cover it.
export const COMPLETED_WORK_MAX_PAGES = 8;
// Expanded Task Graph folded sticky-note geometry in rem so cards scale across all four interface scales.
export const GRAPH_FLOW_REM = {
  nodeW: 10.25,
  nodeH: 4.125,
  gapX: 1.25,
  gapY: 0.75,
  padX: 0.625,
  padY: 0.5,
  portInset: 0.625,
  portMaxStep: 0.625,
} as const;
export const STICKY_FRONTIER_MAX_ROWS = 2;
export const STICKY_COMPACT_DEFAULT_WIDTH_PX = 300;
export const STICKY_COMPACT_LABEL_MIN_REM = 4;
export const STICKY_COMPACT_LABEL_MIN_PX = 64;
export const STICKY_COMPACT_LABEL_MAX_REM = 11.5;
export const STICKY_COMPACT_LABEL_SINGLE_MAX_REM = 12;
export const STICKY_COMPACT_SQUARE_MIN_PX = 18;
export const STICKY_COMPACT_SQUARE_MAX_PX = 28;
export const STICKY_POPOVER_WIDTH_PX = 264;
export const STICKY_POPOVER_MIN_WIDTH_PX = 204;
export const STICKY_POPOVER_PAD_PX = 12;
export const STICKY_POPOVER_GAP_PX = 8;
export const STICKY_POPOVER_TOP_GUARD_PX = 48;
export const STICKY_SYNTHETIC_ENTER_WINDOW_MS = 350;

// Top-bar quick Router input and reply popover geometry and session cap.
export const TOPBAR_ROUTER_POPOVER_TURNS_MAX = 20;
export const TOPBAR_ROUTER_INPUT_MAX_REM = 35;
export const TOPBAR_ROUTER_POPOVER_MAX_HEIGHT_REM = 32;

export const FEISHU_SETUP_POLL_MS = 3_000;
export const MAX_SIDE_CHAT_RETURN_TARGETS = 64;

export const STREAM_PACER_DRAIN_MS = 130;
export const STREAM_PACER_FLUSH_MS = 65;
export const STREAM_PACER_MAX_DT_MS = 50;
export const STREAM_PACER_MIN_CHARS_PER_MS = 0.06;
export const STREAM_CODE_HIGHLIGHT_THROTTLE_MS = 160;
export const STREAM_REVEAL_FADE_MS = 110;
export const STREAM_STORE_MAX_CONVERSATIONS = 64;
export const TERMINAL_XTERM_SCROLLBACK_LINES = 2_000;
export const TERMINAL_PANE_HEIGHT_REM = { min: 9.5, default: 16.5, max: 36 } as const;
export const TERMINAL_CHAT_MIN_REM = 12.5;
export const TERMINAL_PANE_DEFAULT_MAX_RATIO = 0.42;
export const TERMINAL_PANE_DRAG_MAX_RATIO = 0.65;
export const TERMINAL_PANE_KEY_STEP_PX = 24;
export const TERMINAL_STATUS_REFRESH_MS = 5_000;
export const STAGED_IMAGE_PREVIEW_CACHE_MAX = 64;
export const STAGED_SLOTS_MAX = 64;
export const PROJECT_FILES_SEARCH_DEBOUNCE_MS = 180;
export const PROJECT_FILES_STALE_MS = 10_000;
export const MEMORY_AUDIT_CACHE_MAX = 32;
export const MEMORY_TREE_AUDIT_CACHE_MAX = 16;
