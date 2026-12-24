import { qrPath } from "../qr-path.ts";

/** Black on white in both themes, since some scanners cannot read it the other way round. */
export function TargetQrImage({ text, label }: { text: string; label: string }) {
  const { side, d } = qrPath(text);
  return (
    <svg className="t-qr" role="img" aria-label={label} viewBox={`0 0 ${side} ${side}`} shapeRendering="crispEdges">
      <rect width={side} height={side} />
      <path d={d} />
    </svg>
  );
}
