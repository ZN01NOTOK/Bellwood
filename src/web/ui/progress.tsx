import type * as React from "react";
import { Loader } from "./loader.tsx";
import { TruncatedText } from "./truncated-text.tsx";

/** How much of something is used or done, from 0 to 100. It takes the width that it is given and never changes color. */
export function TargetProgress({ value, label }: {
  value: number;
  /** What the bar measures, for a screen reader. */
  label: string;
}) {
  const percent = Math.min(100, Math.max(0, value));
  return (
    <span role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(percent)} className="t-progress">
      <span className="t-progress-fill" style={{ width: `${percent}%` }} />
    </span>
  );
}

/** Groups of bars. Their three columns line up across all groups. */
export function MeterList({ children }: { children: React.ReactNode }) {
  return <div className="t-meters">{children}</div>;
}

export function MeterGroup({ name, busy = false, children }: {
  name: string;
  /** Its values are being read. The ones it has stay. */
  busy?: boolean;
  children?: React.ReactNode;
}) {
  return (
    <section aria-label={name} className="t-meter-group">
      <h3 className="t-meter-title"><TruncatedText>{name}</TruncatedText>{busy && <Loader />}</h3>
      {children && <ul className="t-meter-rows">{children}</ul>}
    </section>
  );
}

export function MeterRow({ name, value, label, title }: {
  name: string;
  value: number;
  label: string;
  /** The whole of what the name says in short, under the pointer. */
  title?: string | undefined;
}) {
  return (
    <li className="t-meter-row" title={title}>
      <span>{name}</span>
      <TargetProgress value={value} label={label} />
      <span className="t-meter-value">{Math.round(value)}%</span>
    </li>
  );
}
