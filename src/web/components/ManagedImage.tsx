import { StatusShimmer } from "./StatusShimmer.tsx";
import { useEffect, useState, type ComponentProps, type ReactNode } from "react";
import { FILE_EXPIRED_TEXT } from "../../shared/index.ts";
import { IMAGE_LOADING_DELAY_MS, IMAGE_PROBE_TIMEOUT_MS } from "../limits.ts";
import { BusyIcon } from "../ui/status-glyphs.tsx";

function imageSource(src: string) {
  if (!URL.canParse(src, location.href)) return null;
  const url = new URL(src, location.href);
  if (!/^https?:$/.test(url.protocol) || url.origin !== location.origin || url.username || url.password) return null;
  const path = url.pathname.replace(/^\/d\/[^/]+\//, "/");
  if (/^\/api\/(uploads|sent-files)\/[^/]+\/[^/]+$/.test(path)) return "stored";
  return /^\/api\/pms\/\d+\/files\/content$/.test(path) ? "project" : null;
}

type Phase = "pending" | "slow" | "ready" | "fade" | "error" | "expired";

function useImagePhase(src: string) {
  const [phase, setPhase] = useState<Phase>("pending");
  useEffect(() => {
    if (phase !== "pending" || !imageSource(src)) return;
    const timeout = setTimeout(() => setPhase(current => current === "pending" ? "slow" : current), IMAGE_LOADING_DELAY_MS);
    return () => clearTimeout(timeout);
  }, [src, phase]);
  useEffect(() => {
    if (phase !== "error" || imageSource(src) !== "stored") return;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), IMAGE_PROBE_TIMEOUT_MS);
    void fetch(src, { headers: { Range: "bytes=0-0" }, cache: "no-store", redirect: "error", signal: controller.signal })
      .then(async response => {
        if (response.status !== 404 || response.headers.get("content-type")?.split(";")[0] !== "application/json") {
          await response.body?.cancel();
          return;
        }
        const body: unknown = await response.json();
        if (!controller.signal.aborted && body && typeof body === "object" && "code" in body && body.code === "not_found") setPhase("expired");
      })
      .catch(() => {})
      .finally(() => clearTimeout(timeout));
    return () => {
      clearTimeout(timeout);
      controller.abort();
    };
  }, [src, phase]);
  return { phase, setPhase };
}

type ImageProps = ComponentProps<"img"> & {
  src: string;
  alt: string;
  frame: "inline" | "thumb" | "card" | "preview" | "lightbox";
  render?: (image: ReactNode) => ReactNode;
  expiredCard?: ReactNode;
  retryCard?: ReactNode;
};

export function ManagedImage(props: ImageProps) {
  const [attempt, setAttempt] = useState({ src: props.src, number: 0 });
  const count = attempt.src === props.src ? attempt.number : 0;
  let src = props.src;
  if (count && imageSource(src)) {
    const url = new URL(src, location.href);
    url.searchParams.set("retry", String(count));
    src = url.href;
  }
  return <ImageAttempt key={src} {...props} src={src} retry={() => setAttempt({ src: props.src, number: count + 1 })} />;
}

function ImageAttempt({ frame, src, retry, render, expiredCard, retryCard, onLoad, ...props }: ImageProps & { retry: () => void }) {
  const { phase, setPhase } = useImagePhase(src);
  const managed = imageSource(src) !== null;
  const note = frame === "lightbox" ? "image-lightbox-note" : "image-note";
  if (phase === "expired") return expiredCard ?? <span className={note}>{FILE_EXPIRED_TEXT}</span>;
  if (phase === "error") {
    if (!managed) return <span className={note}>Can't preview this image</span>;
    return (
      <button type="button" className={note} data-image-frame={frame} aria-label="Retry image" title={props.alt}
        onPointerDown={event => event.stopPropagation()}
        onClick={event => {
          event.preventDefault();
          event.stopPropagation();
          retry();
        }}>
        {retryCard ?? "Retry image"}
      </button>
    );
  }
  const loading = phase === "slow";
  const image = (
    <>
      <img {...props} src={src} data-image-phase={managed ? phase : undefined} data-image-frame={frame}
        onLoad={event => {
          setPhase(loading ? "fade" : "ready");
          onLoad?.(event);
        }}
        onError={() => setPhase("error")} />
      {loading && (
        <span role="status" className={note} aria-label="Loading image">
          {frame === "card" ? <BusyIcon aria-hidden="true" /> : <StatusShimmer text="Loading image…" />}
        </span>
      )}
    </>
  );
  if (frame === "lightbox") return image;
  const content = managed ? <span className="image-holder" data-image-frame={frame}>{image}</span> : image;
  return render ? render(content) : content;
}
