import { useEffect, useState } from "react";
import { ApiError, fetchFileBytes } from "./client.ts";
import { useClient } from "./device-scope.tsx";
import { IMAGE_PROBE_TIMEOUT_MS, IMAGE_RETRY_DELAYS_MS } from "./limits.ts";
import { useDeviceRead } from "./read-view.ts";
import { useDeviceReturn } from "./use-device-return.ts";

/** checking and waiting stand between a failed try and the next one. gone: the computer answered that there is no such file. */
type Phase = "loading" | "checking" | "waiting" | "ready" | "failed" | "gone";

interface Load {
  readonly src: string;
  readonly phase: Phase;
  /** Which try this is. A picture asks its address again only in a new element. */
  readonly attempt: number;
  /** Tries that are left without the reader asking. */
  readonly left: number;
}

const firstOf = (src: string): Load => ({ src, phase: "loading", attempt: 0, left: IMAGE_RETRY_DELAYS_MS.length });
/** What this window holds itself does not get better by asking again. */
const isHeldHere = (src: string) => /^(?:blob|data):/i.test(src);
const isOurs = (src: string) => /^\/(?!\/)/.test(src);

/** The picture element does not say why it failed, so one byte is asked for. */
async function isGone(src: string, signal: AbortSignal): Promise<boolean> {
  if (!isOurs(src)) return false;
  try {
    await fetchFileBytes(src, 1, AbortSignal.any([signal, AbortSignal.timeout(IMAGE_PROBE_TIMEOUT_MS)]));
    return false;
  } catch (error) {
    return error instanceof ApiError && error.status === 404;
  }
}

/** Loads one picture. A short failure is tried again a few times, and after that when its computer or the network is back, or when the reader asks. */
export function useImageLoad(src: string) {
  const { device } = useClient();
  const isOffline = useDeviceRead(device).status === "offline";
  const [kept, setLoad] = useState(() => firstOf(src));
  const load = kept.src === src ? kept : firstOf(src);
  if (load !== kept) setLoad(load);
  const { phase } = load;

  useEffect(() => {
    // Only the try that asked may move on, so a late answer cannot touch a newer one.
    const move = (next: Partial<Load>) => setLoad((now) => (now === load ? { ...now, ...next } : now));
    if (load.phase === "checking") {
      const controller = new AbortController();
      void isGone(load.src, controller.signal).then((gone) => move({ phase: gone ? "gone" : load.left > 0 ? "waiting" : "failed" }));
      return () => controller.abort();
    }
    if (load.phase === "waiting") {
      const timer = setTimeout(() => move({ phase: "loading", attempt: load.attempt + 1, left: load.left - 1 }), IMAGE_RETRY_DELAYS_MS.at(-load.left));
      return () => clearTimeout(timer);
    }
  }, [load]);

  const again = (left: number) => setLoad((now) => (now.phase === "failed" || now.phase === "waiting" ? { ...now, phase: "loading", attempt: now.attempt + 1, left } : now));
  const isBack = () => again(IMAGE_RETRY_DELAYS_MS.length);
  useDeviceReturn(device, isBack);
  useEffect(() => {
    if (phase !== "failed") return;
    const onOnline = () => again(IMAGE_RETRY_DELAYS_MS.length);
    window.addEventListener("online", onOnline);
    return () => window.removeEventListener("online", onOnline);
  }, [phase]);

  return {
    phase,
    attempt: load.attempt,
    onLoad: () => setLoad((now) => (now === load ? { ...now, phase: "ready" } : now)),
    onError: () => setLoad((now) => (now === load ? { ...now, phase: isHeldHere(src) || isOffline ? "failed" : "checking" } : now)),
    retry: () => again(0),
  };
}
