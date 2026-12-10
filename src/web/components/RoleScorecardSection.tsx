import type * as React from "react";
import {
  ROLE_SCORECARD_LONG_WINDOW_DAYS,
  ROLE_SCORECARD_SHORT_WINDOW_DAYS,
  type RoleRateMetric,
  type RoleRevisionComparison,
  type RoleRevisionScore,
  type WorkerRoleBareBaseline,
  type WorkerRoleDetail,
  type WorkerRoleView,
} from "../../shared/index.ts";
import { cn } from "../lib/utils.ts";
import { roleScorecardInlineSummary } from "../worker-roles-model.ts";
import { CollapsibleGroup, INFO_ROW, SettingsGroup } from "./SettingsList.tsx";
import { TimeAgo } from "./TimeAgo.tsx";

export function RoleScorecardInline({ role }: { role: WorkerRoleView }): React.ReactElement | null {
  const inline = roleScorecardInlineSummary(role);
  if (inline === null) return null;
  const text = inline.passText === null ? inline.usageText : `${inline.usageText}, ${inline.passText}`;
  return (
    <span className="type-meta shrink-0 text-muted-foreground tabular-nums" title={inline.tooltip}>
      {text}
    </span>
  );
}

function pct(count: number, total: number): number {
  return Math.round((count / total) * 100);
}

function formatRate(count: number, total: number): string {
  if (total === 0) return "—";
  return `${pct(count, total)}% (${count}/${total})`;
}

function formatMetric(metric: RoleRateMetric): string {
  return formatRate(metric.count, metric.total);
}

function MetricRow({
  label,
  value,
  tone = "default",
  title,
}: {
  label: string;
  value: React.ReactNode;
  tone?: "default" | "success" | "warn" | "danger" | "muted";
  title?: string;
}) {
  const toneClass =
    tone === "success"
      ? "text-success"
      : tone === "warn"
        ? "text-warn-foreground"
        : tone === "danger"
          ? "text-destructive"
          : tone === "muted"
            ? "text-muted-foreground"
            : "text-foreground";
  return (
    <div className={cn(INFO_ROW, "justify-between gap-3")}>
      <span className="info-label type-row min-w-0 truncate text-foreground" title={label}>
        {label}
      </span>
      <span className={cn("type-meta shrink-0 tabular-nums", toneClass)} title={title}>
        {value}
      </span>
    </div>
  );
}

function comparisonTone(c: RoleRevisionComparison): "success" | "danger" | "default" {
  const beforePct = pct(c.before.count, c.before.total);
  const afterPct = pct(c.after.count, c.after.total);
  if (afterPct > beforePct) return "success";
  if (afterPct < beforePct) return "danger";
  return "default";
}

function RevisionBreakdownList({ revisions }: { revisions: readonly RoleRevisionScore[] }) {
  return (
    <ul aria-label="Scorecard by revision">
      {revisions.map((rv) => {
        const rightParts = [`${rv.uses} ${rv.uses === 1 ? "run" : "runs"}`];
        if (rv.settled > 0) rightParts.push(`${pct(rv.firstPass, rv.settled)}% pass (${rv.firstPass}/${rv.settled})`);
        if (rv.deliveredReviewTotal > 0) {
          rightParts.push(`FAIL ${rv.deliveredReviewFail}/${rv.deliveredReviewTotal}`);
        }
        const summary = rightParts.join(", ");
        return (
          <li key={rv.revision} className={cn(INFO_ROW, "justify-between gap-3")}>
            <span className="type-row shrink-0 font-mono text-foreground tabular-nums">{`r${rv.revision}`}</span>
            <span className="type-meta min-w-0 truncate text-muted-foreground tabular-nums" title={summary}>
              {summary}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

export function RoleBareBaselineSection({
  baseline,
  title = `No-role baseline (${ROLE_SCORECARD_LONG_WINDOW_DAYS}d)`,
}: {
  baseline: WorkerRoleBareBaseline;
  title?: string;
}): React.ReactElement | null {
  if (baseline.uses14d === 0 && baseline.lastUsedAt === null) return null;
  return (
    <SettingsGroup
      title={title}
      label={title}
      action={
        baseline.lastUsedAt !== null ? (
          <span className="type-meta shrink-0 text-muted-foreground tabular-nums">
            <TimeAgo at={baseline.lastUsedAt} />
          </span>
        ) : undefined
      }
    >
      <MetricRow
        label={`Runs (${ROLE_SCORECARD_SHORT_WINDOW_DAYS}d / ${ROLE_SCORECARD_LONG_WINDOW_DAYS}d)`}
        value={`${baseline.uses7d} / ${baseline.uses14d}`}
      />
      <MetricRow
        label="First-pass"
        value={formatRate(baseline.firstPass14d, baseline.settled14d)}
        tone={baseline.settled14d === 0 ? "muted" : "default"}
      />
      {baseline.deliveredReviewFail.total > 0 && (
        <MetricRow
          label="Review FAIL (delivered)"
          value={formatMetric(baseline.deliveredReviewFail)}
          tone={baseline.deliveredReviewFail.count > 0 ? "warn" : "default"}
        />
      )}
      {baseline.asReviewerFail.total > 0 && (
        <MetricRow label="Review FAIL (reviewer)" value={formatMetric(baseline.asReviewerFail)} />
      )}
      <MetricRow
        label="Rework"
        value={formatMetric(baseline.rework)}
        tone={baseline.rework.total === 0 ? "muted" : "default"}
      />
      <MetricRow
        label="Timeout"
        value={formatMetric(baseline.timeout)}
        tone={baseline.timeout.total === 0 ? "muted" : "default"}
      />
      <MetricRow
        label="Problem"
        value={formatMetric(baseline.problem)}
        tone={baseline.problem.total === 0 ? "muted" : "default"}
      />
    </SettingsGroup>
  );
}

export function RoleScorecardSection({ detail }: { detail: WorkerRoleDetail }): React.ReactElement {
  const s = detail.scorecard;
  const c = s.revisionComparison;
  const editsLabel = `${s.revisionCount} ${s.revisionCount === 1 ? "edit" : "edits"}`;
  const title = `Scorecard (${ROLE_SCORECARD_LONG_WINDOW_DAYS}d)`;

  return (
    <>
      <SettingsGroup
        title={title}
        label={title}
        action={
          s.lastUsedAt !== null ? (
            <span className="type-meta shrink-0 text-muted-foreground tabular-nums">
              <TimeAgo at={s.lastUsedAt} />
            </span>
          ) : undefined
        }
      >
        <MetricRow
          label={`Runs (${ROLE_SCORECARD_SHORT_WINDOW_DAYS}d / ${ROLE_SCORECARD_LONG_WINDOW_DAYS}d)`}
          value={`${s.uses7d} / ${s.uses14d}`}
        />
        <MetricRow label="Revisions" value={`r${detail.revision} (${editsLabel})`} />
        <MetricRow
          label="First-pass"
          value={formatRate(s.firstPass14d, s.settled14d)}
          tone={s.settled14d === 0 ? "muted" : "default"}
        />
        <MetricRow
          label="Review FAIL (delivered)"
          value={formatMetric(s.deliveredReviewFail)}
          tone={
            s.deliveredReviewFail.total === 0
              ? "muted"
              : s.deliveredReviewFail.count > 0
                ? "warn"
                : "default"
          }
        />
        <MetricRow
          label="Review FAIL (reviewer)"
          value={formatMetric(s.asReviewerFail)}
          tone={s.asReviewerFail.total === 0 ? "muted" : "default"}
        />
        <MetricRow
          label="Rework"
          value={formatMetric(s.rework)}
          tone={s.rework.total === 0 ? "muted" : "default"}
        />
        <MetricRow
          label="Timeout"
          value={formatMetric(s.timeout)}
          tone={s.timeout.total === 0 ? "muted" : "default"}
        />
        <MetricRow
          label="Problem"
          value={formatMetric(s.problem)}
          tone={s.problem.total === 0 ? "muted" : "default"}
        />
        {c !== null && (
          <MetricRow
            label={`Revision delta (r${c.beforeRevisionMax} to r${c.currentRevision})`}
            value={`${pct(c.before.count, c.before.total)}% to ${pct(c.after.count, c.after.total)}%`}
            tone={comparisonTone(c)}
            title={`r${c.beforeRevisionMax} and earlier: ${formatMetric(c.before)}, r${c.currentRevision}: ${formatMetric(c.after)}`}
          />
        )}
      </SettingsGroup>

      {s.byRevision.length > 0 && (
        <div className="info-sec">
          <CollapsibleGroup title="By revision" summary={String(s.byRevision.length)}>
            <RevisionBreakdownList revisions={s.byRevision} />
          </CollapsibleGroup>
        </div>
      )}

      {detail.bareBaseline.uses14d > 0 && <RoleBareBaselineSection baseline={detail.bareBaseline} />}
    </>
  );
}
