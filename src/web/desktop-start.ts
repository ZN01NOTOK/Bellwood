import { matchesMobileShell } from "./useMediaQuery.ts";

const shell = () => matchesMobileShell() ? "mobile" : "desktop";

// A keyboard, a split view or a fold must not swap the shell holding the draft.
export function startShell(): void {
  document.documentElement.dataset.startShell = shell();
}

export function mobileAtStart(): boolean {
  return (document.documentElement.dataset.startShell ?? shell()) === "mobile";
}

export function fitsStart(): boolean {
  return typeof document === "undefined" || mobileAtStart() === matchesMobileShell();
}
