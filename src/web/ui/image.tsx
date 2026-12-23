import { useState } from "react";

/** A picture in a card of its own. When it cannot be read, one sentence stands in its place until src changes. */
export function TargetImage({ src, alt, size = "reply", onOpen }: {
  src: string;
  /** What it shows, or its file name. */
  alt: string;
  /** reply is the one picture of a reply, own is the one picture of your message, small is one of several, question is over the answers, and thumb is a file on its way in. */
  size?: "reply" | "own" | "small" | "question" | "thumb";
  /** Opens it at its full size. */
  onOpen?: () => void;
}) {
  const [failed, setFailed] = useState<string | null>(null);
  if (failed === src) return <span className="t-image-failed" role="img" aria-label={`Can’t open ${alt}`}>{`Can’t open ${alt}`}</span>;
  const picture = <img src={src} alt={alt} loading="lazy" decoding="async" className="t-image" data-size={size} onError={() => setFailed(src)} />;
  if (!onOpen) return picture;
  return (
    <button type="button" title={alt} className="t-image-open" data-size={size} onClick={(event) => {
      // Pointer activation does not focus buttons in every browser.
      event.currentTarget.focus({ preventScroll: true });
      onOpen();
    }}>{picture}</button>
  );
}
