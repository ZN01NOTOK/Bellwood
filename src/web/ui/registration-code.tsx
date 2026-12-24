import { qrPath } from "../qr-path.ts";

export function TargetQrCode({ text, label }: { text: string; label: string }) {
  const { side, path } = qrPath(text);
  return (
    <svg role="img" aria-label={label} viewBox={`0 0 ${side} ${side}`} shapeRendering="crispEdges" className="t-qr-code">
      <rect width={side} height={side} />
      <path d={path} />
    </svg>
  );
}
