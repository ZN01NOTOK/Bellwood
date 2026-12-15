import { Loader2 } from "../ui/icons.ts";

/**
 * Non-DOM-duplicating shimmer overlay rendered via CSS `::before { content: attr(data-text); }`
 * so text queries see a single text node while only compositor-safe transforms animate.
 */
export function ShimmerOverlay({ text }: { text: string }) {
  return (
    <span className="status-shimmer-track" aria-hidden="true">
      <span className="status-shimmer-mask">
        <span className="status-shimmer-beam" data-text={text} />
      </span>
    </span>
  );
}

export function StatusShimmer({ text, className, activity }: { text: string; className?: string; activity?: boolean }) {
  return (
    <span className={className ? `status-shimmer ${className}` : "status-shimmer"}>
      {activity && <Loader2 aria-hidden="true" />}
      {text}
      <ShimmerOverlay text={text} />
    </span>
  );
}
