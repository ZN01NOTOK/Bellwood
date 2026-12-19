import { DARK_COLORS, RADII_PX, SOLID_COLOR_TOKENS, TYPE_ROLES, TYPE_SCALE_REM, UI_SCALE_ROOT_PX } from "../../src/shared/ui-tokens.ts";

export const screens = {
  pm: "chat.normal", worker: "worker.normal", "side-chat": "chat.normal", router: "router.normal",
  stop: "chat.busy", markdown: "chat.markdown", "new-pm": "new-pm.default",
  memory: "profile.normal", profile: "profile.triggers", settings: "settings.general",
} as const;
export type Scene = keyof typeof screens;
export interface Job {
  id: Scene;
  theme: "light" | "dark";
  scale: "md" | "xl";
  viewport: "desktop" | "floor";
  touch: boolean;
}

export function scanPlan(only: string[] | undefined, full: boolean): Job[] {
  const ids = [...new Set(only ?? Object.keys(screens))];
  if (!ids.length) throw new Error("No scenes selected");
  const jobs: Job[] = [];
  for (const name of ids) {
    if (!Object.hasOwn(screens, name)) throw new Error(`Unknown scene "${name}". Choose from ${Object.keys(screens).join(", ")}`);
    const id = name as Scene;
    for (const theme of ["light", "dark"] as const) {
      for (const scale of ["md", "xl"] as const) {
        for (const viewport of ["desktop", "floor"] as const) {
          if (full || (theme === "light" ? scale === "md" && viewport === "desktop" : scale === "xl" && viewport === "floor")) {
            jobs.push({ id, theme, scale, viewport, touch: false });
          }
        }
      }
    }
    if (["pm", "worker", "new-pm", "memory"].includes(id)) {
      jobs.push({ id, theme: "light", scale: "md", viewport: "desktop", touch: true });
    }
  }
  return jobs;
}

function rgb(hex: string) {
  return "rgb(" + hex.slice(1).match(/../g)!.map(pair => parseInt(pair, 16)).join(", ") + ")";
}

export function desktopSpec(scale: Job["scale"], theme: Job["theme"], touch: boolean) {
  const root = UI_SCALE_ROOT_PX[scale];
  const body = root * TYPE_SCALE_REM[TYPE_ROLES.prose.tier];
  const colors = theme === "light" ? SOLID_COLOR_TOKENS : DARK_COLORS;
  return {
    root, body, draft: touch ? Math.max(16, body) : body, code: root * TYPE_SCALE_REM.nav,
    secondary: root * TYPE_SCALE_REM.minor, metadata: root * TYPE_SCALE_REM.xs,
    weight: TYPE_ROLES.prose.weight, markdownLeading: 1.65, bubbleLeading: TYPE_ROLES.prose.lineHeight,
    action: 2 * root, target: touch ? Math.max(44, 2 * root) : 2 * root,
    shell: RADII_PX.shell, field: RADII_PX.panel, dialog: RADII_PX.menu, pill: RADII_PX.pill,
    bubble: RADII_PX.bubble, focus: rgb(colors["--composer-line-focus"]), on: rgb(colors["--preferences-switch"]),
    off: rgb(colors["--preferences-switch-off"]), focusFill: rgb(colors["--slot-hover"]), composerFocus: rgb(colors["--hover-strong"]),
  };
}
