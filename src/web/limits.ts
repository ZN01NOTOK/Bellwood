import { MESSAGE_PAGE_SIZE } from "../shared/limits.ts";
import { SHELL_GEOMETRY_PX } from "../shared/ui-tokens.ts";

export const PROFILE_SAVED_MS = 1_500;
export const COPIED_RESET_MS = 1500;
export const PIN_REPEAT_MS = 400;
export const IMAGE_LOADING_DELAY_MS = 180;
export const IMAGE_PROBE_TIMEOUT_MS = 4500;
// A picture that failed is asked for again after each of these, and then only when something changed.
export const IMAGE_RETRY_DELAYS_MS: readonly number[] = [500, 2_000, 5_000];
export const SCROLLBAR_IDLE_HIDE_MS = 900;
export const LOAD_OLDER_DISTANCE_PX = 40;
// Conversations of the new desktop that reopen where they were left.
export const CHAT_PLACES_MAX = 1000;
export const PANEL_TABS_MAX = 100;
export const HISTORY_IDLE_MS = 60;
export const ACTIVITY_HEIGHT_RATIO = 0.4;
export const ACTIVITY_HEIGHT_REM = 9;
export const ACTIVITY_WINDOW_SIZE = MESSAGE_PAGE_SIZE * 2;
// Projects whose questions were folded away and still wait.
export const FOLDED_PROJECTS_MAX = 200;
export const ASK_HISTORY_MAX_PAGES = 32;
// A question, a permission or a strip takes no press that began before it had stood still this long.
export const TAB_CLOSE_GUARD_MS = 300;
export const TAB_RELEASE_MS = 2000;
export const TAB_POINTER_SLOP = 6;
export const TAB_RELEASE_DISTANCE = 40;
export const SETTLE_MS = 500;
export const TOUCH_CLICK_TIMEOUT_MS = 500;
export const MAX_PENDING_POINTERS = 8;
export const POPUP_SEARCH_MS = 1_000;
export const POPUP_SEARCH_MAX_CHARS = 128;
// How long a question that was answered elsewhere keeps saying so.
export const ANSWERED_NOTICE_MS = 2_000;
export const TOAST_MS = 4_000;
export const DESKTOP_RETRY_AFTER_MS = 3_000;
// Under the fade at the top of the conversation with Router.
export const ROUTER_CARD_TOP_PX = 24;
export const NEAR_BOTTOM_DISTANCE_PX = 80;
export const SCROLL_ROUNDING_PX = 1;
export const LAYOUT_CACHE_PER_ARRAY_MAX = 64;
export const DECISION_DRAFTS_MAX = 200;
// A month of Workers per computer. Beyond it the oldest conversation left out of a snapshot counts as gone.
export const UNLISTED_CONVERSATIONS_MAX = 300;
// Ended projects and conversations told apart per computer. A request older than all of them counts as ended.
export const READ_REMOVALS_MAX = 1_000;
export const QUERY_GENERATIONS_MAX = 512;
// Reads kept after their screen closes: enough to revisit a morning's projects without holding a month of pages.
export const OFFSCREEN_READS_MAX = 64;
export const OFFSCREEN_READS_MAX_BYTES = 16 * 1024 * 1024;
export const OFFSCREEN_READ_TTL_MS = 30 * 60_000;
export const EMPTY_READ_RETRY_MS = 3_000;

export const COMPOSER_MAX_HEIGHT_PX = 180;
export const COMPOSER_SINGLE_ROW_SLACK_PX = 4;
export const COMPOSER_WRAP_PROBE_CHARS = 512;
export const HEADER_ICON = { className: "size-4", strokeWidth: 1.75 } as const;
export const HEADER_TOOL_CLASS = "touch-slot size-8 shrink-0 rounded-full text-muted-foreground hover:text-foreground aria-expanded:bg-hover-strong aria-expanded:text-foreground";
export const TOOL_ACTIVITY_PROMOTE_MS = 200;
export const SECOND_TICK_MS = 1_000;
export const MINUTE_TICK_MS = 60_000;
// Usage re-reads the daemon snapshot this often only while a vendor probe is in flight.
export const QUOTA_REFRESHING_POLL_MS = 1_000;
// Fallback poll while any vendor catalog reports probing and WS push has not yet settled it.
export const MODEL_CATALOG_PROBING_POLL_MS = 1_500;

// Workbench column widths are rem so they follow the interface scale.
export const SHELL_LIST_REM = { min: 11.5, default: 16.25, max: 25 } as const;
export const SHELL_PANEL_REM = { min: 18, default: 25, max: 50 } as const;
export const SHELL_CHAT_MIN_REM = 20;
export const SHELL_GAP_PX = SHELL_GEOMETRY_PX.shellGap;
// Native macOS and Windows desktop minimum window bounds for Default scale; runtime sync updates width per active scale.
export const DESKTOP_WINDOW_MIN_PX = { width: 960, height: 560 } as const;
// Margin rounded up to a 4px grid so 125% to 250% DPI scaling never truncates a native window below the desktop layout minimum.
export const DESKTOP_WINDOW_DPI_MARGIN_PX = 2;

// One month is about 300 finished Workers plus their graphs; 8 pages of COMPLETED_WORK_PAGE_SIZE (50) cover it.
export const COMPLETED_WORK_MAX_PAGES = 8;
// The desktop work panel lists this many finished items under Recent before View all history.
export const RECENT_WORK_ROWS = 3;
export const MAX_CACHED_PM_WORKERS = 64;
// Worker group titles are display labels; longer names from a misbehaving daemon are cut here.
export const WORKER_GROUP_MAX_CHARS = 120;
export const GRAPH_CONTEXT_STEP_LIMIT = 6;
export const GRAPH_FLOW_REM = {
  nodeW: 1.875,
  nodeH: 0.875,
  gapX: 0.9375,
  gapY: 0.5,
  padX: 0.625,
  padY: 0.5,
  minimapH: 4.5,
  minimapRowStep: 1.25,
  minimapMaxH: 5.5,
  minimapPad: 0.375,
  portInset: 0.1875,
  portMaxStep: 0.25,
} as const;
export const OVERVIEW_DEFAULT_WIDTH_PX = 300;
export const OVERVIEW_TOOLTIP_GAP_PX = 6;
export const OVERVIEW_TOOLTIP_PAD_PX = 8;
export const OVERVIEW_SYNTHETIC_ENTER_WINDOW_MS = 350;

// A visible page retries a lost remote computer quickly at first, then falls back to the shared exponential delay.
export const REMOTE_FAST_RETRY = { firstMs: 1_000, nextMs: 2_000, windowMs: 30_000 } as const;
// Unlock, network change and a device coming back often arrive together and need one new connection.
export const WAKE_COALESCE_MS = 1_000;
// Writes stay paused until the next check, so hints merge into one check without a long wait.
export const DEVICE_VERIFY_SPACING_MS = 3_000;

// The daemon waits this long for GitHub, well after this page gave up on the answer.
export const SIGN_IN_UNANSWERED_MS = 5 * 60_000;
export const FEISHU_SETUP_POLL_MS = 3_000;
export const ROUTER_HOST_FAILOVER_GRACE_MS = 3_000;
export const CHANNELS_GROUP_SEARCH_THRESHOLD = 8;
export const CHANNELS_GROUPS_AUTO_COLLAPSE_COUNT = 6;

export const STREAM_PACER_DRAIN_MS = 130;
export const STREAM_PACER_FLUSH_MS = 65;
export const STREAM_PACER_MAX_DT_MS = 50;
export const STREAM_PACER_MIN_CHARS_PER_MS = 0.06;
/** The longest that a formula which is still being written may stop the text on the phone. */
export const STREAM_FORMULA_WAIT_MS = 300;
export const STREAM_CODE_HIGHLIGHT_THROTTLE_MS = 160;
export const STREAM_REVEAL_FADE_MS = 110;
export const STREAM_STORE_MAX_CONVERSATIONS = 64;

export const REPLAY_TIMEOUT_MS = 5_000;
export const SNAPSHOT_ARRIVAL_MAX_CHARS = 1_000_000;

/** How replies appear on the new desktop. Lengths of text are in em, so a full Chinese character counts one. */
export const REPLY_PLAY = {
  /** The text on screen stays about this far behind the text that has arrived. */
  lagS: 3,
  /** Em each second that is still easy on the eye. Above it the speed rises only partly with the backlog. */
  comfort: 70,
  catchUp: 0.2,
  /** Once the whole text is here, it never goes slower than this. */
  floor: 42,
  /** The speed drifts towards its goal within about this time. */
  easeS: 0.6,
  /** The last characters slow down. */
  landS: 0.25,
  landMin: 9,
  /** After a stop, or once the reader answers, the rest comes within about a second. */
  hurryS: 0.12,
  hurryEaseS: 0.1,
  /** The first characters wait for a small supply, unless the text is already whole. */
  gatherMs: 700,
  /** How long one character takes to appear. */
  fadeMs: 700,
  /** A frame that comes later than this was not drawn at all, as in a hidden window. */
  awayMs: 1000,
  maxFrameMs: 50,
  /** A stream that ended waits this long for its message. */
  orphanMs: 5_000,
  /** The next line starts to open when this part of the current one is written. */
  opensAt: 0.35,
  firstLineOpen: 0.8,
  lookAheadEm: 24,
  heightOmega: 11,
  emPerChar: 0.8,
  /** A table starts with this many lines. Its columns then keep their width. */
  tableLinesFirst: 6,
  /** A longer message is simply there. */
  maxChars: 20_000,
} as const;
export const TERMINAL_XTERM_SCROLLBACK_LINES = 2_000;
export const TERMINAL_PANE_HEIGHT_REM = { min: 9.5, default: 16.5, max: 36 } as const;
export const TERMINAL_CHAT_MIN_REM = 12.5;
export const TERMINAL_PANE_DEFAULT_MAX_RATIO = 0.42;
export const TERMINAL_PANE_DRAG_MAX_RATIO = 0.65;
export const TERMINAL_STATUS_REFRESH_MS = 5_000;
export const TERMINAL_PROJECTS_MAX = 64;
export const STAGED_IMAGE_PREVIEW_CACHE_MAX = 64;
export const STAGED_SLOTS_MAX = 64;
export const PROJECT_FILES_SEARCH_DEBOUNCE_MS = 180;
export const PROJECT_FILES_VISITS_MAX = 64;
export const PROJECT_FILES_STALE_MS = 10_000;
// Folders one visit to the file tree keeps open. Opening one more closes the oldest.
export const PROJECT_FILES_EXPANDED_MAX = 200;
// Folders read at once, well below what a computer answers at a time, so a large tree never runs into its limit.
export const PROJECT_FILES_READS_MAX = 6;
export const PROVIDER_AUTH_FLOW_TRACK_MAX = 64;
export const MEMORY_AUDIT_CACHE_MAX = 32;
export const MEMORY_TREE_AUDIT_CACHE_MAX = 16;
// Vectors can grow past their native size in Fit without making small charts dominate the window.
export const CHART_FIT_MAX_SCALE = 2.5;

// Image lightbox zoom range, button step factor, and wheel sensitivity per pixel of scroll (pinch gestures arrive as ctrl+wheel).
export const LIGHTBOX_ZOOM = { min: 0.05, max: 8, step: 1.25, wheelPerPx: 0.002, pinchPerPx: 0.01 } as const;
// The fitted image takes at most this share of the window and keeps these rem gutters clear for the controls on the scrim.
export const LIGHTBOX_FIT = { widthRatio: 0.84, heightRatio: 0.82, gutterXRem: 3, gutterYRem: 4 } as const;
// A press on the scrim that travels farther than this before release is a pan, not a dismiss.
export const LIGHTBOX_CLICK_SLOP_PX = 4;
export const LIGHTBOX_PAN_STEP_PX = 48;
export const WORK_SEARCH_DELAY_MS = 200;
export const WORK_PAGE_EDGE_PX = 160;
// One project event often brings several changes; a list on screen is read once for all of them.
export const WORK_REREAD_DELAY_MS = 16;
export const WORK_REREAD_MAX_WAIT_MS = 2_000;
// Enough to look for a reader who moves on twice, each time with the page below their row.
export const WORK_PLACE_READS_MAX = 6;

// Waiting cards kept of one computer: far above a month of real questions, low enough for a small phone. An account has at most MESH_MAX_DEVICES_PER_ACCOUNT computers.
export const WAITING_ENTRIES_PER_DEVICE_MAX = 2_048;
export const WAITING_ENTRIES_PER_DEVICE_MAX_BYTES = 4 * 1024 * 1024;
export const WAITING_READS = { perDevice: 2, total: 4 } as const;
// A list that changed while it was read is read again after this pause, so a burst costs one more read.
export const WAITING_REREAD_MS = 300;
export const WAITING_RETRY = { firstMs: 3_000, maxMs: 60_000 } as const;
// Smaller differences are the time an answer spent on the way, not a wrong clock.
export const WAITING_CLOCK_SLACK_MS = 2_000;
// Answers of one computer that are sent or checked at once. None of these may be forgotten, so further ones wait.
export const CARD_ANSWERS_UNSETTLED_MAX = 32;
// Answers that arrived or failed, kept for the screens that still show their card.
export const CARD_ANSWERS_KEPT_MAX = 64;
export const NOTIFIED_CARDS_MAX = 4_096;
// A list read in one go starts over when it changes between two pages, and gives up after twice the pages it may hold.
export const WORK_WHOLE_READS_MAX = 2 * COMPLETED_WORK_MAX_PAGES;
export const MATH_CACHE_MAX = 500;
export const MATH_LOAD_RETRY_MS = 5_000;
