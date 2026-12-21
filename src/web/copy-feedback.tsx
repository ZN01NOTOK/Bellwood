import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useMobileShell } from "./shell-layout.ts";
import { COPIED_RESET_MS } from "./limits.ts";

async function copyText(text: string, fallback: boolean): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    if (!fallback) return false;
  }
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
    area.remove();
  }
}

export function useCopyFeedback(resetMs = COPIED_RESET_MS, mode: "clipboard-only" | "with-fallback" = "with-fallback") {
  const [result, setResult] = useState<boolean | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const generation = useRef(0);
  useEffect(() => () => {
    generation.current++;
    clearTimeout(timer.current);
  }, []);
  const copy = useCallback((text: string) => {
    const attempt = ++generation.current;
    clearTimeout(timer.current);
    setResult(null);
    void copyText(text, mode === "with-fallback").then((success) => {
      if (attempt !== generation.current) return;
      setResult(success);
      timer.current = setTimeout(() => setResult(null), resetMs);
    });
  }, [resetMs, mode]);
  return useMemo(() => ({ copied: result === true, failed: result === false, copy }), [result, copy]);
}

export function CopyFailure() {
  return useMobileShell() ? null : <span role="alert" className="type-meta text-danger">Copy failed</span>;
}
