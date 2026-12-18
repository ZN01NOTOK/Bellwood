export function ShimmerOverlay({ text }: { text: string }) {
  return (
    <span className="status-shimmer-track" aria-hidden="true">
      <span className="status-shimmer-mask">
        <span className="status-shimmer-beam" data-text={text} />
      </span>
    </span>
  );
}

export function StatusShimmer({ text, className }: { text: string; className?: string }) {
  return (
    <span className={className ? `status-shimmer ${className}` : "status-shimmer"}>
      {text}
      <ShimmerOverlay text={text} />
    </span>
  );
}
