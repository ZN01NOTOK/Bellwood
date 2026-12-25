import { errorTitle } from "./format.ts";
import { LOCAL_DEVICE } from "./devices.ts";
import type { ShellModel } from "./components/WorkPanelShell.tsx";

const SIGN_IN_ON_COMPUTER = "On a computer, open the sign-in link printed in the terminal at startup";
const SIGN_IN_ON_PHONE = "On a phone, scan the code under Settings → Security & Access → Sign in on another device on a signed-in computer";

/** The Mac app looks for this test id to sign in again by itself, so only a signed-out page may carry it. */
export const SIGNED_OUT_TEST_ID = "unauthenticated";

export type ShellGate =
  | { readonly kind: "loading" }
  | { readonly kind: "signed-out"; readonly lines: readonly string[] }
  | { readonly kind: "failed"; readonly text: string; readonly tip: string | undefined; readonly hint: string | undefined; readonly retry: () => void };

/** What stands in front of the workbench, in words that every look shows. Null lets it through. */
export function shellGateOf({ local, route, routedDevice, fleet }: Pick<ShellModel, "local" | "route" | "routedDevice" | "fleet">, mobile: boolean): ShellGate | null {
  const { phase, loadError } = local.state;
  if (phase === "loading" || (route?.device !== undefined && routedDevice === undefined && !fleet.listed)) return { kind: "loading" };
  if (phase === "unauthorized") return { kind: "signed-out", lines: mobile ? [SIGN_IN_ON_PHONE, SIGN_IN_ON_COMPUTER] : [SIGN_IN_ON_COMPUTER, SIGN_IN_ON_PHONE] };
  if (phase !== "error") return null;
  return {
    kind: "failed",
    text: loadError?.text ?? "Can't reach the daemon",
    tip: loadError ? errorTitle(loadError) : undefined,
    hint: loadError?.hint ?? undefined,
    retry: () => void fleet.hub(LOCAL_DEVICE).reload(),
  };
}
