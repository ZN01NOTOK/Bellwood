import { createContext, useCallback, useLayoutEffect, useRef, useState } from "react";
import type { ShellModel } from "./components/WorkPanelShell.tsx";
import { useUnsavedGuard } from "./unsaved-guard.tsx";
import type { SideChatStart } from "./use-side-chat.ts";
import { resolveReference, type Destination, type ReferenceRequest } from "./work-reference.ts";

export const OpenReference = createContext<((ref: ReferenceRequest) => void) | null>(null);

interface Flight {
  key: string;
  controller: AbortController;
  result: ReturnType<typeof resolveReference>;
}

export function useWorkReference(model: ShellModel, commit: (to: Destination) => void, draft?: SideChatStart | null, panel?: string) {
  const { guard, register } = useUnsavedGuard();
  const current = useRef({ model, commit, draft });
  const intent = useRef(0);
  const flight = useRef<Flight | null>(null);
  const [notice, setNotice] = useState<{ id: string; text: string; busy: boolean } | null>(null);
  const cancel = useCallback(() => {
    intent.current++;
    setNotice(null);
  }, []);
  useLayoutEffect(() => { current.current = { model, commit, draft }; });
  useLayoutEffect(() => {
    const stop = () => {
      cancel();
      flight.current?.controller.abort();
      flight.current = null;
    };
    const onAction = (event: MouseEvent) => {
      if (flight.current && event.target instanceof Element && event.target.closest("button, a, [role=menuitem], [role=button]")) cancel();
    };
    document.addEventListener("click", onAction, true);
    window.addEventListener("popstate", stop);
    window.addEventListener("hashchange", stop);
    return () => {
      stop();
      document.removeEventListener("click", onAction, true);
      window.removeEventListener("popstate", stop);
      window.removeEventListener("hashchange", stop);
    };
  }, [model.navigation.nav, panel, draft?.draft, cancel]);

  const open = useCallback((ref: ReferenceRequest) => {
    const { model } = current.current;
    const nav = model.navigation.nav;
    if (nav.settings) return;
    const token = ++intent.current;
    const id = String(token);
    const key = JSON.stringify(ref);
    if (flight.current?.key !== key) {
      flight.current?.controller.abort();
      const controller = new AbortController();
      flight.current = { key, controller, result: resolveReference(model, ref, controller.signal) };
    }
    const pending = flight.current;
    const label = ref.kind === "group" ? "Task group" : "Worker";
    const fail = () => setNotice({ id, busy: false, text: label + " unavailable" });
    setNotice({ id, busy: true, text: "Opening " + label.toLowerCase() });
    void pending.result.catch(() => undefined).then(check => {
      if (flight.current === pending) flight.current = null;
      if (intent.current !== token || nav !== current.current.model.navigation.nav) return;
      if (!check?.(current.current.model)) return fail();
      setNotice(null);
      // The confirmation itself accepts pointer and keyboard input. Only a change of visit or access invalidates it.
      const editing = current.current.draft;
      const release = register(() => !!editing && (!!editing.text.get() || editing.staging.files.length > 0));
      guard(() => {
        const now = current.current;
        if (intent.current !== token || now.model.navigation.nav !== nav || now.draft?.draft !== editing?.draft) return;
        const target = check(now.model);
        if (!target) return fail();
        now.commit(target);
      });
      release();
    });
  }, [guard, register]);
  return { open, notice, dismiss: cancel };
}
