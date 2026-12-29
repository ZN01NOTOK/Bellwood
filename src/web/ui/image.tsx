import type * as React from "react";
import { useImageLoad } from "../use-image-load.ts";
import { ImageOff } from "./target-icons.ts";

/** A picture in a frame of its own, which keeps its size while the picture loads and when it cannot be opened. */
export function TargetImage({ src, alt, size = "reply", onOpen, sourceRange, linked }: {
  src: string;
  sourceRange?: string | undefined;
  /** What it shows, or its file name. */
  alt: string;
  /** reply is the one picture of a reply, own is the one picture of your message, small is one of several, question is over the answers, and thumb is a file on its way in. */
  size?: "reply" | "own" | "small" | "question" | "thumb";
  /** Opens it at its full size. */
  onOpen?: () => void;
  /** Inside a link only the link itself can be interactive. */
  linked?: boolean;
}) {
  const { phase, attempt, onLoad, onError, retry } = useImageLoad(src);
  const failed = phase === "failed" || phase === "gone";
  const shown = phase === "loading" || phase === "ready";
  const words = `Can’t open ${alt}`;
  const frame = {
    className: "t-image",
    "data-source": sourceRange,
    "data-source-image": sourceRange ? "" : undefined,
    "data-size": size,
    "data-state": failed ? "failed" : phase === "ready" ? phase : attempt > 0 ? "again" : "loading",
  };
  const content = (
    <>
      {shown && <img key={attempt} src={src} alt={alt} loading="lazy" decoding="async" onLoad={onLoad} onError={onError} />}
      {failed && <ImageOff />}
      {failed && size !== "small" && size !== "thumb" && <span>Can’t open</span>}
    </>
  );
  const press = linked || phase === "gone" ? undefined : phase === "failed" ? retry : onOpen;
  if (!press) return <span {...frame} {...(shown ? {} : { role: "img", "aria-label": failed ? words : alt })} title={failed ? words : undefined}>{content}</span>;
  const onClick = (event: React.MouseEvent<HTMLButtonElement>) => {
    // Pointer activation does not focus buttons in every browser.
    event.currentTarget.focus({ preventScroll: true });
    if (failed) {
      event.preventDefault();
      event.stopPropagation();
    }
    press();
  };
  return <button type="button" {...frame} title={failed ? words : alt} aria-label={failed ? `${words}. Try again` : undefined} onClick={onClick}>{content}</button>;
}
