import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import type * as React from "react";
import { useMobileShell } from "./shell-layout.ts";
import { Button } from "./ui/button.tsx";
import { Dialog, DialogContent, DialogFooter } from "./ui/dialog.tsx";

export interface UnsavedGuardValue {
  readonly register: (isDirty: () => boolean) => () => void;
  readonly guard: (action: () => void) => void;
}

const NOOP_GUARD: UnsavedGuardValue = {
  register: () => () => {},
  guard: (action) => action(),
};

const UnsavedGuardContext = createContext<UnsavedGuardValue>(NOOP_GUARD);

export function DiscardConfirmDialog({
  open,
  message = "Your unsaved edits will be lost.",
  onKeep,
  onDiscard,
}: {
  open: boolean;
  message?: string;
  onKeep: () => void;
  onDiscard: () => void;
}): React.ReactElement {
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) onKeep(); }}>
      <DialogContent title="Discard unsaved changes?" className="max-w-110">
        <p className="text-minor">{message}</p>
        <DialogFooter>
          <Button type="button" variant="ghost" size="sm" onClick={onKeep}>
            Keep editing
          </Button>
          <Button type="button" variant="destructive" size="sm" onClick={onDiscard}>
            Discard
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function UnsavedGuardProvider({
  children,
  look = "legacy",
}: {
  children: React.ReactNode;
  look?: "legacy" | "new";
}): React.ReactElement {
  const mobile = useMobileShell();
  const checkersRef = useRef(new Set<() => boolean>());
  // Re-entrant guard calls inside an already-confirmed discard transition must not prompt a second time.
  const bypassingRef = useRef(false);
  const [pendingAction, setPendingAction] = useState<(() => void) | null>(null);

  const register = useCallback((isDirty: () => boolean) => {
    checkersRef.current.add(isDirty);
    return () => {
      checkersRef.current.delete(isDirty);
    };
  }, []);

  const guard = useCallback((action: () => void) => {
    if (!bypassingRef.current) {
      for (const check of checkersRef.current) {
        if (check()) {
          setPendingAction(() => action);
          return;
        }
      }
    }
    action();
  }, []);

  const value = useMemo<UnsavedGuardValue>(() => ({ register, guard }), [register, guard]);

  const keepEditing = useCallback(() => setPendingAction(null), []);
  const confirmDiscard = useCallback(() => {
    const next = pendingAction;
    setPendingAction(null);
    if (next === null) return;
    bypassingRef.current = true;
    try {
      next();
    } finally {
      bypassingRef.current = false;
    }
  }, [pendingAction]);

  return (
    <UnsavedGuardContext.Provider value={value}>
      {children}
      {/* Unmount with the desktop navigation so the destination's layout effect sees focus released. */}
      {(pendingAction !== null || (look === "legacy" && mobile)) && (
        <DiscardConfirmDialog
          open={pendingAction !== null}
          onKeep={keepEditing}
          onDiscard={confirmDiscard}
        />
      )}
    </UnsavedGuardContext.Provider>
  );
}

export function useUnsavedGuard(): UnsavedGuardValue {
  return useContext(UnsavedGuardContext);
}

export function useRegisterUnsaved(dirty: boolean): void {
  const { register } = useUnsavedGuard();
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;

  useEffect(() => register(() => dirtyRef.current), [register]);

  useEffect(() => {
    if (!dirty) return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [dirty]);
}
