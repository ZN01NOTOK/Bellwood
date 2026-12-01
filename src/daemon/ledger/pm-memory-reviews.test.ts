import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LedgerRequestError, utf8Bytes, type MessageId, type PmId, type SessionId } from "../../shared/index.ts";
import type { HubArgs, HubCommand } from "../../shared/hub.ts";
import type { Ledger } from "../../shared/ledger.ts";
import {
  PM_MEMORY_CORE_BUDGET_BYTES,
  PM_MEMORY_ENTRY_MAX_BYTES,
  PM_MEMORY_PROJECT_TTL_DAYS,
  PM_MEMORY_REVIEW_IDLE_MS,
  PM_MEMORY_REVIEW_MIN_GAP_MS,
  PM_MEMORY_REVIEW_RETRY_MS,
} from "../../shared/limits.ts";
import { pmMemoryDirPath } from "../../shared/paths.ts";
import type { Db } from "../store/index.ts";
import { openTestDb } from "../store/test-helpers.ts";
import { createResolveFolder } from "./files.ts";
import { createLedger, type LedgerOptions } from "./index.ts";

const START = Date.parse("2026-12-01T12:00:00Z");
const DAY_MS = 24 * 60 * 60 * 1000;

let now: number;
let root: string;
let dataHome: string;
let db: Db;
let ledger: Ledger;
let pmId: PmId;
let sessionId: SessionId;
let conversationId: number;

const isoDay = (offsetDays: number) => new Date(now + offsetDays * DAY_MS).toISOString().slice(0, 10);
const options = (): LedgerOptions => ({
  now: () => now,
  dataHome,
  pmHomeRoot: join(dataHome, "pm-home"),
  worktreesDir: join(dataHome, "worktrees"),
  resolveFolder: createResolveFolder({ dataHome, userHome: root }),
  osSandboxed: () => true,
});
const memoryDir = () => pmMemoryDirPath(join(dataHome, "state", "pm-memory"), pmId);
const hub = <C extends HubCommand>(command: C, args: HubArgs<C>) => ledger.hubCall(sessionId, command, args);
const setPersonaAsUser = (text: string) => ledger.editPersona(pmId, { text }, { kind: "user" });
const memoryWakeups = () =>
  db.all<{ id: MessageId; status: string; text: string }>(
    `SELECT id, status, text FROM messages
      WHERE conversation_id = ? AND sender = 'system' AND json_extract(meta, '$.event') = 'pm.wakeup'
        AND json_extract(meta, '$.source') = 'memory' ORDER BY id`,
    conversationId,
  );
const rejection = (fn: () => unknown): LedgerRequestError => {
  try {
    fn();
  } catch (error) {
    if (error instanceof LedgerRequestError) return error;
    throw error;
  }
  throw new Error("expected a LedgerRequestError");
};
const settleWakeup = (id: MessageId, ok: boolean) => {
  ledger.applyDriverEvent(sessionId, { type: "message.delivered", messageIds: [id], at: now });
  ledger.applyDriverEvent(sessionId, { type: "message.processing", messageIds: [id], at: now });
  ledger.applyDriverEvent(sessionId, {
    type: "turn.ended", messageIds: [id], at: now, ok, interrupted: false, durationMs: 1,
    ...(ok ? {} : { error: { subtype: "error_during_execution", message: "vendor crashed" } }),
  });
};

const feedback = (i: number, size = 400) => `- [feedback] rule ${i} ${"r".repeat(size)}`;
const nearBudgetPersona = () => Array.from({ length: 20 }, (_, i) => feedback(i)).join("\n");

beforeEach(() => {
  now = START;
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "bellwood-pm-memory-reviews-")));
  dataHome = join(root, "state");
  db = openTestDb();
  ledger = createLedger(db, options());
  const created = ledger.createPm({ name: "PM", vendor: "claude", mode: "manage_only", persona: "" });
  pmId = created.pm.id;
  sessionId = created.sessionId;
  conversationId = created.conversation.id;
});

afterEach(() => {
  ledger.close?.();
  db.close();
  rmSync(root, { recursive: true, force: true });
});

describe("PM writes to always-loaded memory", () => {
  it("S1 and two consecutive turns: a valid save replies with usage, a later save past the budget is refused and changes nothing", () => {
    const first = nearBudgetPersona();
    const saved = hub("persona.edit", { text: first, reason: "remember rules" });
    expect(saved.data.change).not.toBeNull();
    expect(saved.text).toContain(`${(utf8Bytes(first) / 1024).toFixed(1)} / ${PM_MEMORY_CORE_BUDGET_BYTES / 1024} KB`);

    const grown = `${first}\n${Array.from({ length: 5 }, (_, i) => feedback(100 + i)).join("\n")}`;
    expect(utf8Bytes(grown)).toBeGreaterThan(PM_MEMORY_CORE_BUDGET_BYTES);
    const error = rejection(() => hub("persona.edit", { text: grown, reason: "more rules" }));
    expect(error.code).toBe("invalid");
    expect(error.message).toContain(`${PM_MEMORY_CORE_BUDGET_BYTES / 1024} KB`);
    expect(hub("persona.show", {}).data.text).toBe(first);
  });

  it("S2: refuses one new note over the per-note limit and names the limit", () => {
    const longNote = `- [feedback] ${"长".repeat(400)}`;
    expect(utf8Bytes(longNote)).toBeGreaterThan(PM_MEMORY_ENTRY_MAX_BYTES);
    const error = rejection(() => hub("persona.edit", { text: `- [user] short\n${longNote}` }));
    expect(error.code).toBe("invalid");
    expect(error.message).toContain(String(PM_MEMORY_ENTRY_MAX_BYTES));
  });

  it("S3: accepts a shrinking PM edit of an over-budget persona the user saved", () => {
    const legacy = Array.from({ length: 30 }, (_, i) => feedback(i)).join("\n");
    expect(utf8Bytes(legacy)).toBeGreaterThan(PM_MEMORY_CORE_BUDGET_BYTES);
    setPersonaAsUser(legacy);
    const shorter = Array.from({ length: 26 }, (_, i) => feedback(i)).join("\n");
    expect(utf8Bytes(shorter)).toBeGreaterThan(PM_MEMORY_CORE_BUDGET_BYTES);
    expect(hub("persona.edit", { text: shorter }).data.change).not.toBeNull();
  });

  it("S5: refuses a new undated project note", () => {
    const error = rejection(() => hub("persona.edit", { text: "- [project] Release is frozen" }));
    expect(error.code).toBe("invalid");
    expect(hub("persona.edit", { text: `- [project ${isoDay(0)}] Release is frozen` }).data.change).not.toBeNull();
  });
});

describe("launch-time expiry", () => {
  it("S4: a new session leaves out expired dated notes while persona show still has them", () => {
    const text = `- [user] Co-maintainer.\n- [project ${isoDay(-PM_MEMORY_PROJECT_TTL_DAYS - 1)}] v1 released\n- [project ${isoDay(-1)}] v2 in review`;
    setPersonaAsUser(text);
    const persona = ledger.getLaunchContext(sessionId).pm.persona;
    expect(persona).not.toContain("v1 released");
    expect(persona).toContain("v2 in review");
    expect(hub("persona.show", {}).data.text).toBe(text);
  });

  it("S10: the launch context names the PM's memory directory", () => {
    expect(ledger.getLaunchContext(sessionId).pm.memoryDir).toBe(memoryDir());
  });
});

describe("runPmMemoryReviews", () => {
  it("S7: queues one Memory wakeup by itself once the PM has been idle, and never a second while it is open", () => {
    setPersonaAsUser(nearBudgetPersona());
    expect(ledger.runPmMemoryReviews().queued).toEqual([]);
    now += PM_MEMORY_REVIEW_IDLE_MS;
    expect(ledger.runPmMemoryReviews().queued).toEqual([pmId]);
    expect(memoryWakeups()).toEqual([expect.objectContaining({ status: "queued", text: expect.stringMatching(/^【/) })]);
    setPersonaAsUser(`${nearBudgetPersona()}\n- [user] changed while queued`);
    now += PM_MEMORY_REVIEW_IDLE_MS;
    expect(ledger.runPmMemoryReviews().queued).toEqual([]);
    expect(memoryWakeups()).toHaveLength(1);
  });

  it("S6: lists orphan and oversize memory files in the wakeup", () => {
    setPersonaAsUser("- [reference] Workflow: workflow.md");
    mkdirSync(memoryDir(), { recursive: true });
    writeFileSync(join(memoryDir(), "workflow.md"), "steps");
    writeFileSync(join(memoryDir(), "notes.md"), "loose");
    writeFileSync(join(memoryDir(), "product-gaps.md"), "g".repeat(70 * 1024));
    now += PM_MEMORY_REVIEW_IDLE_MS;
    expect(ledger.runPmMemoryReviews().queued).toEqual([pmId]);
    const [wakeup] = memoryWakeups();
    expect(wakeup!.text).toContain("notes.md");
    expect(wakeup!.text).toContain("product-gaps.md");
    expect(wakeup!.text).not.toContain("workflow.md");
  });

  it("story 4: a finished review is not repeated for unchanged memory, even after a restart", () => {
    setPersonaAsUser(nearBudgetPersona());
    now += PM_MEMORY_REVIEW_IDLE_MS;
    ledger.runPmMemoryReviews();
    settleWakeup(memoryWakeups()[0]!.id, true);
    now += PM_MEMORY_REVIEW_MIN_GAP_MS + PM_MEMORY_REVIEW_IDLE_MS;
    expect(ledger.runPmMemoryReviews().queued).toEqual([]);

    ledger.close?.();
    ledger = createLedger(db, options());
    expect(ledger.runPmMemoryReviews().queued).toEqual([]);
    expect(memoryWakeups()).toHaveLength(1);
  });

  it("restart with a queued wakeup keeps it and queues nothing new", () => {
    setPersonaAsUser(nearBudgetPersona());
    now += PM_MEMORY_REVIEW_IDLE_MS;
    ledger.runPmMemoryReviews();
    ledger.close?.();
    ledger = createLedger(db, options());
    now += PM_MEMORY_REVIEW_IDLE_MS;
    expect(ledger.runPmMemoryReviews().queued).toEqual([]);
    expect(memoryWakeups()).toEqual([expect.objectContaining({ status: "queued" })]);
  });

  it("S8: a failed review is queued again after PM_MEMORY_REVIEW_RETRY_MS", () => {
    setPersonaAsUser(nearBudgetPersona());
    now += PM_MEMORY_REVIEW_IDLE_MS;
    ledger.runPmMemoryReviews();
    settleWakeup(memoryWakeups()[0]!.id, false);
    expect(memoryWakeups()[0]!.status).toBe("failed");
    now += PM_MEMORY_REVIEW_RETRY_MS - 1;
    expect(ledger.runPmMemoryReviews().queued).toEqual([]);
    now += 1;
    expect(ledger.runPmMemoryReviews().queued).toEqual([pmId]);
    expect(memoryWakeups()).toHaveLength(2);
  });

  it("skips archived PMs and resumes after unarchive without extra state", () => {
    setPersonaAsUser(nearBudgetPersona());
    ledger.archivePm(pmId);
    now += PM_MEMORY_REVIEW_IDLE_MS;
    expect(ledger.runPmMemoryReviews().queued).toEqual([]);
    ledger.unarchivePm(pmId);
    now += PM_MEMORY_REVIEW_IDLE_MS;
    expect(ledger.runPmMemoryReviews().queued).toEqual([pmId]);
  });

  it("one month of daily edits near the budget queues at most one review a day", () => {
    const base = nearBudgetPersona();
    for (let d = 0; d < 30; d++) {
      setPersonaAsUser(`${base}\n- [project ${isoDay(0)}] day ${d} status`);
      now += PM_MEMORY_REVIEW_IDLE_MS;
      ledger.runPmMemoryReviews();
      const open = memoryWakeups().filter((m) => m.status === "queued");
      for (const m of open) settleWakeup(m.id, true);
      now += DAY_MS - PM_MEMORY_REVIEW_IDLE_MS;
    }
    expect(memoryWakeups().length).toBeGreaterThan(0);
    expect(memoryWakeups().length).toBeLessThanOrEqual(30);
  });
});
