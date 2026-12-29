import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ShellContent, ShellModel } from "../../../components/WorkPanelShell.tsx";
import { routeDeviceOf } from "../../../devices.ts";
import { useUnsavedGuard } from "../../../unsaved-guard.tsx";
import { takeLostFocus } from "../../../use-kept-scroll.ts";
import type { ListActions } from "./ProjectList.tsx";

export function useProjectNavigation(model: ShellModel, shell: ShellContent, picking: { current: boolean }, floating: boolean) {
  const { guard } = useUnsavedGuard();
  const { navigate } = model;
  const { select, routerSummary: { onSelect }, openNewPm, openSettingsSection, accountTarget } = shell;
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const routerRef = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (open && !floating) {
      setOpen(false);
      routerRef.current?.focus({ preventScroll: true });
    }
  }, [floating, open]);

  const visit = useCallback((move: () => void) => {
    setOpen(false);
    guard(() => {
      move();
    });
  }, [guard]);
  const pick = useCallback<ListActions["pick"]>(ref => visit(() => { picking.current = true; select(ref); }), [visit, select, picking]);
  const info = useCallback<ListActions["info"]>((device, pmId) => {
    visit(() => navigate({ view: "profile", pmId, ...routeDeviceOf(device) }));
  }, [visit, navigate]);
  const actions = useMemo<ListActions>(() => ({
    pick, info,
    create: device => {
      // The button inside the popup will be gone when the form returns focus.
      trigger.current?.focus({ preventScroll: true });
      setOpen(false);
      openNewPm(device);
    },
    router: () => visit(onSelect),
    settings: () => { setOpen(false); openSettingsSection("scale"); },
    account: () => { setOpen(false); openSettingsSection(accountTarget); },
  }), [pick, info, openNewPm, visit, onSelect, openSettingsSection, accountTarget]);
  const created = (device: string, id: number) => {
    shell.setCreating(false);
    visit(() => shell.created(device, id));
  };
  const { creating, setCreating } = shell;
  const wasFormClosed = useRef(false);
  const closeCreation = useCallback(() => {
    wasFormClosed.current = true;
    setCreating(false);
  }, [setCreating]);
  useEffect(() => {
    if (creating || !wasFormClosed.current) return;
    wasFormClosed.current = false;
    // The button that opened the form is a new one if the window changed its width meanwhile.
    takeLostFocus(trigger.current ?? routerRef.current);
  }, [creating]);
  return { actions, open, setOpen, trigger, routerRef, created, closeCreation };
}
