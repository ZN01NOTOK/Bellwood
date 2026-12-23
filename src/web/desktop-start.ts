import { create } from "zustand";
import { matchesMobileShell } from "./useMediaQuery.ts";

const PROGRESS_KEY = "agent-hub.desktopProgress.v1";

export type DesktopLook = "legacy" | "new";

interface DesktopStart {
  /** Whether General shows the switch: there is a finished screen, and this page did not open on a phone. */
  readonly offered: boolean;
  readonly look: DesktopLook;
  /** The shell this page opened with. Null follows the window, as the outgoing desktop does. */
  readonly mobile: boolean | null;
}

export const useDesktopStart = create<DesktopStart>(() => ({ offered: false, look: "legacy", mobile: null }));

function readChoice(): DesktopLook {
  try {
    return sessionStorage.getItem(PROGRESS_KEY) === "new" ? "new" : "legacy";
  } catch {
    return "legacy";
  }
}

/** Once per document, before the first render: a keyboard, a split view or a fold must not swap the shell that holds what is being typed. */
export function startDesktop(finishedScreens: number): void {
  if (finishedScreens === 0) return;
  const mobile = matchesMobileShell();
  const look = readChoice();
  if (look === "new") document.documentElement.dataset.startShell = mobile ? "mobile" : "desktop";
  useDesktopStart.setState({ offered: !mobile, look, mobile: look === "new" ? mobile : null });
}

/** Whether a reload now would open the same shell. */
export function fitsStart(): boolean {
  const { mobile } = useDesktopStart.getState();
  return mobile === null || mobile === matchesMobileShell();
}

/** The choice for the next load of this window. False when it did not stick. */
export function saveDesktopLook(look: DesktopLook): boolean {
  try {
    if (look === "new") sessionStorage.setItem(PROGRESS_KEY, look);
    else sessionStorage.removeItem(PROGRESS_KEY);
  } catch {
    return false;
  }
  return readChoice() === look;
}

/** Goes back without a load, for a new desktop that broke. It needs no storage. */
export function leaveNewDesktop(): void {
  saveDesktopLook("legacy");
  delete document.documentElement.dataset.startShell;
  useDesktopStart.setState({ look: "legacy", mobile: null });
}
