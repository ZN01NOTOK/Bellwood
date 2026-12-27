// Made-up task groups behind the same window arithmetic as the daemon, for tests and for the browser page. No account, no ledger.
import { EMPTY_TOKEN_USAGE } from "../shared/domain.ts";
import { TASK_GROUP_PAGE_BYTES, TASK_GROUP_PAGE_SIZE, TASK_GROUP_REPORT_CHARS } from "../shared/limits.ts";
import type { GroupCandidate, GroupEvent, GroupMember, GroupReport, HistoryItem, TaskGroup, WorkPage, WorkQuery } from "../shared/task-groups.ts";
import { ApiError } from "./client.ts";
import type { WorkerEntry } from "./selectors.ts";

export const PM_CONVERSATION = 3;
const CONVERSATIONS_FROM = 5000;

export const conversationOf = (workerId: number) => CONVERSATIONS_FROM + workerId;
export const refused = (status: number) => new ApiError(status, { code: null, text: "Refused", raw: "" });

export function memberOf(workerId: number, over: Partial<GroupMember> = {}): GroupMember {
  return {
    workerId, conversationId: conversationOf(workerId), title: `Task ${workerId}`, roleId: null, roleRevision: null, roleName: null, status: "open",
    endedAt: null, purgedAt: null, activity: "idle", preparing: false, sandboxApprovalPending: false, joinedEventId: workerId, latestReport: null, ...over,
  };
}

export function reportOf(workerId: number, messageId: number, over: Partial<GroupReport> = {}): GroupReport {
  return {
    source: { kind: "ungrouped" }, workerId, pmConversationId: PM_CONVERSATION, messageId, createdAt: 0, summary: null, status: "done", beforeJoin: false, ...over,
  };
}

/** The live list holds the same Worker without what only the group's record knows. */
export function liveOf(member: GroupMember, taskGroup: TaskGroup, over: Partial<WorkerEntry> = {}): WorkerEntry {
  const { workerId, conversationId, title, activity, preparing, sandboxApprovalPending } = member;
  return {
    workerId, conversationId, title, taskGroup, preparing, sandboxApprovalPending, activityUnknown: activity === null, ...(activity ? { activity } : {}),
    ended: member.endedAt !== null, usage: EMPTY_TOKEN_USAGE, tone: "neutral", ...over,
  };
}

/** One computer with one task group. `log` holds what was asked, as `active top`, `active 20` or `history around worker:30`. */
export class WorkWindowServer {
  group: TaskGroup = { id: 12, name: "Payment fixes" };
  revision = 1;
  active: GroupMember[] = [];
  ended: GroupMember[] = [];
  completed: HistoryItem[] = [];
  groups: GroupCandidate[] = [];
  events: GroupEvent[] = [];
  reports: GroupReport[] = [];
  texts = new Map<number, string>();
  readonly log: string[] = [];
  /** Runs before every answer. It may change the group, wait or refuse. */
  before: ((query: WorkQuery) => unknown) | undefined;
  /** What one row weighs, for pages that are cut short by their size. */
  rowBytes = 900;

  change(edit?: () => void): void {
    edit?.();
    this.revision++;
  }

  live(): WorkerEntry[] {
    return [...this.active, ...this.ended].map((member) => liveOf(member, this.group));
  }

  asked(section: string): string[] {
    return this.log.filter((line) => line.startsWith(`${section} `));
  }

  async answer(query: WorkQuery): Promise<WorkPage> {
    const { window, section, messageId, cursor, around } = query;
    this.log.push(`${messageId ? "original" : section ?? window} ${cursor?.split("/")[1] ?? (around ? `around ${around}` : "top")}`);
    await this.before?.(query);
    const base = { pmId: 1, revision: this.revision, group: this.group };
    if (messageId) return { ...base, kind: "original", ...this.text(messageId, cursor) } as WorkPage;
    switch (window) {
      case "recent":
      case "completed": return { ...base, kind: "completed", ...this.cut(this.completed, (item) => item.kind === "graph" ? `graph:${item.graphId}` : `worker:${item.workerId}`, query) };
      case "idle": return { ...base, kind: "groups", ...this.cut(this.groups.filter(g => g.status === "open"), item => `group:${item.id}`, query) };
      case "groups": return { ...base, kind: "groups", ...this.cut(this.groups, (item) => `group:${item.id}`, query) };
      case "members": return { ...base, kind: "members", section, ...this.cut(section === "active" ? this.active : this.ended, (row) => `worker:${row.workerId}`, query) } as WorkPage;
      case "activity": return { ...base, kind: "history", ...this.cut(this.events, (row) => `event:${row.eventId}`, query) } as WorkPage;
      case "reports": {
        const reports = this.reports.filter((report) => report.workerId === query.workerId);
        if (reports.length === 0) throw refused(404);
        return { ...base, kind: "reports", workerId: query.workerId, ...this.cut(reports, (row) => `report:${row.messageId}`, query) } as WorkPage;
      }
      case "workers": {
        const found = [...this.active, ...this.ended].filter((member) => `#${member.workerId}` === query.search);
        return { ...base, kind: "workers", ...this.cut(found, (row) => `worker:${row.workerId}`, query) } as WorkPage;
      }
      default: throw refused(400);
    }
  }

  private text(messageId: number, cursor?: string) {
    const report = this.reports.find((item) => item.messageId === messageId);
    const text = this.texts.get(messageId);
    if (!report || text === undefined) throw refused(404);
    const [, start = 0] = cursor?.split("/").map(Number) ?? [];
    const chars = [...text];
    const at = (from: number) => `text/${from}`;
    const end = start + TASK_GROUP_REPORT_CHARS;
    return {
      items: [{ ...report, workerConversationId: conversationOf(report.workerId), text: chars.slice(start, end).join("") }],
      next: end < chars.length ? at(end) : null,
      ...(start > 0 ? { previous: at(Math.max(0, start - TASK_GROUP_REPORT_CHARS)) } : {}),
    };
  }

  private cut<Item>(list: readonly Item[], keyOf: (item: Item) => string, { cursor, around, limit = TASK_GROUP_PAGE_SIZE }: WorkQuery) {
    const total = list.length;
    const [revision, offset = 0, was] = cursor?.split("/").map(Number) ?? [];
    if (cursor && (revision !== this.revision || was !== total)) throw refused(409);
    const reverse = cursor !== undefined && offset < 0;
    const place = around?.split(",").map((key) => list.findIndex((item) => keyOf(item) === key)).find((index) => index >= 0);
    const end = reverse ? -offset : total;
    let start = cursor ? (reverse ? Math.max(0, end - limit) : offset) : Math.max(0, Math.min(total - limit, (place ?? 0) - Math.floor(limit / 2)));
    const items = list.slice(start, start + Math.min(end - start, limit));
    while (items.length > 1 && items.length * this.rowBytes > TASK_GROUP_PAGE_BYTES) {
      const size = Math.floor(items.length / 2);
      if (reverse || (place !== undefined && place >= start + size)) {
        items.splice(0, size);
        start += size;
      } else items.splice(size);
    }
    const at = (index: number) => `${this.revision}/${index}/${total}`;
    return { items, total, previous: start > 0 ? at(-start) : null, next: start + items.length < total ? at(start + items.length) : null };
  }
}

/** A group of `count` Workers numbered from 1, the newest first as the computer sends them. #60 waits for you and every third one works. */
export function crowd(count: number, ended = 5): WorkWindowServer {
  const server = new WorkWindowServer();
  server.active = Array.from({ length: count }, (_, i) => count - i).map((id) =>
    memberOf(id, { activity: id % 3 === 0 ? "working" : "idle", sandboxApprovalPending: id === 60 }));
  server.ended = Array.from({ length: ended }, (_, i) => 1000 + ended - i).map((id) => memberOf(id, { status: "ended", activity: null, endedAt: Date.now() - id }));
  return server;
}
