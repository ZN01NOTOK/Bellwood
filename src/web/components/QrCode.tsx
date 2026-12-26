import { qrPath } from "../qr-path.ts";

export function QrCode({ text, label, className }: { text: string; label: string; className?: string }) {
  const { side, d } = qrPath(text);
  return (
    <svg role="img" aria-label={label} viewBox={`0 0 ${side} ${side}`} shapeRendering="crispEdges" className={className}>
      <rect width={side} height={side} className="fill-background" />
      <path d={d} className="fill-foreground" />
    </svg>
  );
}
