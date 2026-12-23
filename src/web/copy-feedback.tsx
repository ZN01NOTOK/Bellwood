import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useMobileShell } from "./shell-layout.ts";
import { COPIED_RESET_MS } from "./limits.ts";

type CopyMode = "clipboard-only" | "with-fallback" | "fallback-restore-focus";

async function copyText(text: string, mode: CopyMode): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    if (mode === "clipboard-only") return false;
  }
  const previous = mode === "fallback-restore-focus" ? document.activeElement : null;
  const area = document.createElement("textarea");
  area.value = text;
  area.style.position = "fixed";
  area.style.opacity = "0";
  document.body.append(area);
  try {
    area.select();
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    if (document.activeElement === area && previous instanceof HTMLElement) previous.focus({ preventScroll: true });
    area.remove();
  }
}

export function useCopyFeedback(resetMs = COPIED_RESET_MS, mode: CopyMode = "with-fallback") {
  const [result, setResult] = useState<{ success: boolean; expiresAt: number } | null>(null);
  const generation = useRef(0);
  useLayoutEffect(() => () => {
    generation.current++;
  }, []);
  // Activity preserves the result while hidden but disconnects its timer.
  useLayoutEffect(() => {
    if (result === null) return;
    const remaining = result.expiresAt - performance.now();
    if (remaining <= 0) {
      setResult(null);
      return;
    }
    const timer = setTimeout(() => setResult(null), remaining);
    return () => clearTimeout(timer);
  }, [result]);
  const copy = useCallback((text: string) => {
    const attempt = ++generation.current;
    setResult(null);
    void copyText(text, mode).then((success) => {
      if (attempt !== generation.current) return;
      setResult({ success, expiresAt: performance.now() + resetMs });
    });
  }, [resetMs, mode]);
  return useMemo(() => ({ copied: result?.success === true, failed: result?.success === false, copy }), [result, copy]);
}

export function CopyFailure() {
  return useMobileShell() ? null : <span role="alert" className="type-meta text-danger">Copy failed</span>;
}
