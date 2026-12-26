import { UI_TARGET } from "../../src/shared/ui-target.ts";
import { UI_SCALE_ROOT_PX } from "../../src/shared/ui-tokens.ts";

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
  const { typeRem, rhythmRem, radiiPx, colors } = UI_TARGET;
  const body = root * typeRem.message.size;
  const palette = colors[theme];
  return {
    root, body, draft: touch ? Math.max(16, body) : body, code: root * typeRem.code.size,
    fieldText: touch ? Math.max(16, body) : root * typeRem.text.size,
    weight: typeRem.message.weight, messageLine: root * typeRem.message.line, codeLine: root * typeRem.code.line,
    action: root * rhythmRem.iconButton.large, target: root * rhythmRem.chip.height,
    shell: radiiPx.messageBox, field: 0, dialog: radiiPx.window, pill: radiiPx.pill,
    bubble: radiiPx.ownMessage, focus: rgb(palette.ink), on: rgb(palette.action), off: rgb(palette.edge),
    raised: rgb(palette.raised), edge: rgb(palette.edge), rim: rgb(palette.rim),
    switchWidth: root * rhythmRem.switch.width, switchHeight: root * rhythmRem.switch.height,
    labelWidth: root * rhythmRem.form.label,
  };
}
