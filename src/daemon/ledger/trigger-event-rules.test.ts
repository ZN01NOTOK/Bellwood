import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { HubArgs, HubCommand } from "../../shared/hub.ts";
import type { TriggerEventInput } from "../../shared/trigger-event.ts";
import type { Db } from "../store/index.ts";
import { openTestDb } from "../store/test-helpers.ts";
import { triggerForUi } from "../trigger-ui.ts";
import { createLedger, type SqliteLedger } from "./index.ts";
import { recordTriggerEventRunIn, updateTriggerEventRunIn } from "./trigger-event-runs.ts";
import { activeTriggerEvents } from "./trigger-store.ts";

let db: Db;
let ledger: SqliteLedger;
let root: string;
let session: number;
let pmId: number;
let project: number;
let conversation: number;
let sandbox: boolean;
let now: number;
const open = () => createLedger(db, {
  now: () => now, pmHomeRoot: join(root, "pm-home"), dataHome: join(root, "data"), userHome: root,
  roleMemoryDir: join(root, "roles"), readonlyKernelSandboxed: () => sandbox,
});
beforeEach(() => {
  db = openTestDb();
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "bw-rule-")));
  const folder = join(root, "project");
  for (const dir of [folder, join(root, "pm-home"), join(root, "roles")]) mkdirSync(dir);
  sandbox = false;
  now = 1_700_000_000_000;
  ledger = open();
  const pm = ledger.createPm({ name: "owner", persona: "", folder });
  session = pm.sessionId;
  pmId = pm.pm.id;
  project = pm.project!.id;
  conversation = pm.conversation.id;
});
afterEach(() => {
  vi.unstubAllEnvs();
  ledger.close();
  db.close();
  rmSync(root, { recursive: true, force: true });
});
const hub = <C extends HubCommand>(command: C, args: HubArgs<C>) => ledger.hubCall(session, command, args).data;
const add = (event: TriggerEventInput = { kind: "report" }) => hub("trigger.add", { name: "rule", event, body: "remind" }).trigger;
const show = (triggerId: number) => hub("trigger.show", { triggerId });
const actor = { kind: "user" } as const;

it.each(["clock", "event"])("guards both directions of a %s switch without repeating a successful write", kind => {
  const rule = kind === "event" ? add() : ledger.addTrigger(pmId, { name: "alarm", on: "hub clock --daily 09:00", body: "check" });
  const toggle = (seen: typeof rule) => ledger.setTriggerEnabled(rule.id, !seen.enabled, triggerForUi(seen).toggleVersion);
  const paused = toggle(rule);
  expect(toggle(rule)).toEqual(paused);
  const resumed = toggle(paused);
  expect(toggle(paused)).toEqual(resumed);
  expect(() => toggle(rule)).toThrow(/trigger changed/);
  const again = toggle(resumed);
  expect(() => toggle(paused)).toThrow(/trigger changed/);
  expect(show(rule.id).trigger).toMatchObject({ enabled: false, revision: 4 });
  const edited = hub("trigger.edit", { triggerId: rule.id, body: "edited" }).trigger;
  expect(() => toggle(again)).toThrow(/trigger changed/);
  expect(toggle(edited).enabled).toBe(true);
});

it("keeps commands distinct, increments only effective revisions and cancels obsolete checks", () => {
  const { id: triggerId } = add();
  const old = hub("trigger.add", { name: "alarm", on: "hub clock --daily 09:00", body: "check" }).trigger;
  expect(ledger.triggers.load().map(rule => rule.id)).toEqual([old.id]);
  expect(() => hub("trigger.edit", { triggerId, on: "echo ok" })).toThrow(/转换/);
  expect(() => hub("trigger.edit", { triggerId: old.id, event: { kind: "report" } })).toThrow(/转换/);
  expect(() => hub("trigger.add", { name: "x", event: { kind: "report" }, once: true, body: "x" })).toThrow(/--once/);
  expect(() => hub("trigger.test", { triggerId: old.id })).toThrow(/内部事件/);
  const run = recordTriggerEventRunIn(db, {
    pmId, triggerId, revision: 1, kind: "report", delivery: "attached", sourceId: "m", firedAt: now, status: "prepared",
  })!;
  expect(show(triggerId).runs[0]?.eventRun?.status).toBe("prepared");
  expect(hub("trigger.edit", { triggerId, name: "rule" }).trigger.revision).toBe(1);
  expect(hub("trigger.edit", { triggerId, body: "new" }).trigger.revision).toBe(2);
  expect(show(triggerId).runs[0]?.eventRun?.status).toBe("cancelled");
  expect(updateTriggerEventRunIn(db, run, { status: "sent", updatedAt: now })).toBe(false);
  expect(hub("trigger.pause", { triggerId }).trigger.revision).toBe(3);
  expect(hub("trigger.edit", { triggerId, event: { kind: "worker-brief" } }).trigger).toMatchObject({ revision: 4, enabled: false });
  expect(ledger.setTriggerEnabled(triggerId, true)).toMatchObject({ revision: 5, event: { kind: "worker-brief" } });
  expect(ledger.triggers.load().map(rule => rule.id)).toEqual([old.id]);
  ledger.removeTrigger(triggerId);
  expect(db.all("SELECT * FROM trigger_event_runs")).toEqual([]);
});

it("scopes role identity across rename, deletion and reuse and emits committed revisions", () => {
  const info = { summary: "reports", text: "read" };
  const roleId = ledger.setWorkerRole(actor, project, "dev", info).role.id;
  const { id: triggerId } = add({ kind: "report", role: "dev" });
  const second = add();
  ledger.updateWorkerRoleById(actor, project, roleId, { name: "author" });
  expect(hub("trigger.edit", { triggerId, name: "updated" }).trigger.event).toMatchObject({ roleId, role: "author" });
  const changed: number[] = [];
  ledger.onChange(change => {
    if (change.type === "trigger.updated") changed.push(change.data.trigger.id);
  });
  ledger.removeWorkerRole(actor, project, "author");
  expect(changed).toEqual([triggerId]);
  expect(show(triggerId).trigger).toMatchObject({ revision: 3, enabled: false, lastError: expect.stringContaining("角色") });
  expect(show(second.id).trigger.enabled).toBe(true);
  const next = ledger.setWorkerRole(actor, project, "author", info).role.id;
  expect(next).not.toBe(roleId);
  expect(() => ledger.setTriggerEnabled(triggerId, true)).toThrow(/角色/);
  hub("trigger.edit", { triggerId, event: { kind: "report", role: "author" } });
  expect(ledger.setTriggerEnabled(triggerId, true).event?.roleId).toBe(next);
});

it("requires sandbox on add, edit and resume, while saved and draft trials have no delivery effects", () => {
  const event = { kind: "report", check: "check-private" } as const;
  expect(() => add(event)).toThrow(/沙箱/);
  sandbox = true;
  const { id: triggerId } = add(event);
  ledger.setTriggerEnabled(triggerId, false);
  sandbox = false;
  expect(() => hub("trigger.edit", { triggerId, name: "renamed" })).toThrow(/沙箱/);
  expect(() => ledger.setTriggerEnabled(triggerId, true)).toThrow(/沙箱/);
  const counts = () => ["messages", "actions", "triggers", "trigger_event_runs"].map(table => db.get(`SELECT count(*) FROM ${table}`));
  const before = counts();
  expect(hub("trigger.test", { triggerId })).toMatchObject({ matched: 0, unknown: 0 });
  expect(hub("trigger.test", { event })).toMatchObject({ matched: 0 });
  expect(counts()).toEqual(before);
  expect(ledger.triggers.load()).toEqual([]);
  expect(show(triggerId).trigger.event?.check).toBe(event.check);
  expect(db.all("SELECT args FROM hub_calls WHERE args LIKE '%check-private%' OR result LIKE '%check-private%'")).toEqual([]);
});

it("blocks guest access to event data and preserves existing collaborator command access", () => {
  const { id: triggerId } = add();
  const origin = { kind: "feishu", openId: "ou_guest1", name: "guest", role: "guest", mode: "shared", guestTier: "collaborator", context: [] };
  db.run(`INSERT INTO messages (conversation_id,session_id,sender,kind,text,meta,dedupe_key,status,created_at,updated_at)
    VALUES (?,?,'user','text','request',?,'guest','processing',1,1)`, conversation, session, JSON.stringify({ origin }));
  expect(() => add()).toThrow(/访客/);
  expect(() => hub("trigger.test", { triggerId })).toThrow(/访客/);
  expect(() => hub("trigger.edit", { triggerId, body: "x" })).toThrow(/访客/);
  expect(() => hub("trigger.resume", { triggerId })).toThrow(/访客/);
  expect(() => show(triggerId)).toThrow(/访客/);
  expect(hub("trigger.list", {}).triggers).toEqual([]);
  expect(hub("trigger.add", { name: "clock", on: "hub clock --daily 08:00", body: "alarm" }).trigger.enabled).toBe(true);
});

it("rejects other owners, missing group filters, invalid conditions and old PM sessions", () => {
  const { id: triggerId } = add();
  const other = ledger.createPm({ name: "other", persona: "" });
  expect(() => ledger.hubCall(other.sessionId, "trigger.test", { triggerId })).toThrow(/不是你/);
  expect(() => add({ kind: "report", groupId: 99 })).toThrow(/任务组/);
  expect(() => hub("trigger.test", { triggerId, groupId: 99 })).toThrow(/任务组/);
  expect(() => add({ kind: "report", nth: 3, serial: 2 })).toThrow(/--nth/);
  const next = db.run(`INSERT INTO agent_sessions(role,conversation_id,pm_id,vendor,vendor_session_id,cwd,add_dirs,generation,status,created_at,updated_at)
    SELECT role,conversation_id,pm_id,vendor,'next',cwd,add_dirs,generation+1,'idle',created_at,updated_at FROM agent_sessions WHERE id=?`, session).lastInsertRowid;
  expect(ledger.hubCall(next, "trigger.show", { triggerId }).data.trigger.id).toBe(triggerId);
  expect(() => add()).toThrow(/当前项目经理/);
  expect(() => hub("trigger.test", { triggerId })).toThrow(/当前项目经理/);
});

it("expires rules and leaves archived rules paused after restore", () => {
  const { id } = hub("trigger.add", { name: "short", body: "brief", event: { kind: "report" }, expiresMs: 100 }).trigger;
  now += 100;
  expect(activeTriggerEvents(db, pmId, "report", now)).toEqual([]);
  expect(show(id).trigger).toMatchObject({ enabled: false, revision: 2, status: "expired" });
  const rule = add();
  ledger.archivePm(pmId);
  ledger.unarchivePm(pmId);
  expect(activeTriggerEvents(db, pmId, "report", now)).toEqual([]);
  expect(ledger.setTriggerEnabled(rule.id, false)).toMatchObject({ revision: 2, enabled: false });
});

it("disables the feature across a restart without disabling old timers or blocking reads and removal", () => {
  const { id: triggerId } = add();
  hub("trigger.add", { name: "clock", on: "hub clock --daily 08:00", body: "alarm" });
  expect(hub("status", {})).toMatchObject({ workCapabilities: { triggerEvents: true } });
  ledger.close();
  vi.stubEnv("AGENT_HUB_DISABLE_TRIGGER_EVENTS", "1");
  ledger = open();
  expect(hub("status", {})).not.toHaveProperty("workCapabilities.triggerEvents");
  expect(ledger.triggers.load()).toHaveLength(1);
  expect(activeTriggerEvents(db, pmId, "report", now)).toEqual([]);
  expect(show(triggerId).trigger.enabled).toBe(false);
  expect(() => add()).toThrow(/已停用/);
  expect(() => hub("trigger.test", { triggerId })).toThrow(/已停用/);
  expect(() => ledger.setTriggerEnabled(triggerId, true)).toThrow(/已停用/);
  ledger.setTriggerEnabled(triggerId, false);
  ledger.removeTrigger(triggerId);
  expect(hub("trigger.list", {}).triggers).toHaveLength(1);
});

it("replays only owned reports and distinguishes missing evidence from zero matches", () => {
  const workerConversation = db.run("INSERT INTO conversations(kind,pm_id,title,created_at) VALUES('worker',?,'W',?)", pmId, now).lastInsertRowid;
  const workerId = db.run(`INSERT INTO workers(project_id,pm_id,pm_conversation_id,worker_conversation_id,title,task,workspace,status,created_at,updated_at)
    VALUES(?,?,?,?,'W','Task','main','open',?,?)`, project, pmId, conversation, workerConversation, now, now).lastInsertRowid;
  const report = (key: string, sessionId: number | null, triggerKind?: "report") => db.run(
    `INSERT INTO messages(conversation_id,session_id,worker_id,sender,kind,text,meta,dedupe_key,created_at,updated_at)
     VALUES(?,?,?,'system','worker','report',?,?,?,?)`, conversation, sessionId, workerId,
    JSON.stringify({ event: "report", triggerKind, status: "done", taskGroupAtReport: null }), key, now, now).lastInsertRowid;
  const sourceMessageId = report("notified", session, "report");
  const silent = report("silent", null, "report");
  expect(hub("trigger.test", { event: { kind: "report", status: "done" } })).toMatchObject({
    matched: 2, unknown: 0, peakPerHour: 2, examples: [
      { workerId, sourceId: String(silent), sourceMessageId: undefined, result: "match" },
      { workerId, sourceId: String(sourceMessageId), sourceMessageId, result: "match" },
    ],
  });
  expect(hub("trigger.test", { event: { kind: "report", status: "problem" } })).toMatchObject({ matched: 0, unknown: 0 });
  const serial = () => hub("trigger.test", { event: { kind: "report", serial: 2 } });
  expect(serial()).toMatchObject({ matched: 0, unknown: 0, complete: true });
  const legacy = report("legacy", null);
  expect(serial()).toMatchObject({ matched: 0, unknown: 0, complete: true });
  db.run("UPDATE messages SET meta=json_remove(meta,'$.taskGroupAtReport') WHERE id=?", silent);
  expect(serial()).toMatchObject({ matched: 0, unknown: 1, complete: false,
    examples: [{ sourceId: String(silent), result: "unknown", reason: "group_missing" }] });
  const trial = hub("trigger.test", { event: { kind: "report" } });
  expect(trial).toMatchObject({ matched: 2, unknown: 1, complete: false });
  expect(trial.examples[0]).toMatchObject({ sourceId: String(legacy), result: "unknown", reason: "report_unconfirmed" });
  const other = ledger.createPm({ name: "other", persona: "" });
  expect(ledger.hubCall(other.sessionId, "trigger.test", { event: { kind: "report" } }).data)
    .toMatchObject({ matched: 0, unknown: 0, examples: [] });
});

it("applies trial group overrides only inside the saved scope and current PM", () => {
  const create = (id: number) => db.run("INSERT INTO task_groups(pm_id,name) VALUES(?, 'A')", id).lastInsertRowid;
  const groupId = create(pmId);
  const second = create(pmId);
  const foreign = create(ledger.createPm({ name: "other", persona: "" }).pm.id);
  const event = { kind: "report", groupId } as const;
  const triggerId = add(event).id;
  const trial = hub("trigger.test", { triggerId, groupId });
  expect(trial).toEqual(hub("trigger.test", { event }));
  expect(trial).toMatchObject({ scanned: 0, matched: 0, unknown: 0, complete: true, peakPerHour: 0, examples: [] });
  expect(() => hub("trigger.test", { triggerId, groupId: second })).toThrow(/不一致/);
  expect(() => hub("trigger.test", { event: { kind: "report" }, groupId: foreign })).toThrow(/任务组/);
  expect(() => hub("trigger.test", { event, triggerId })).toThrow(/选一个/);
});

it("pauses old filtered reports once, preserving explicit choices across rollback and retry", () => {
  const all = add({ kind: "report" }).id;
  const old = add({ kind: "report", status: "done" }).id;
  const paused = add({ kind: "report", status: "problem" }).id;
  const review = add({ kind: "review-result", status: "done" }).id;
  const serial = add({ kind: "before-worker-start", status: "problem", serial: 2 }).id;
  ledger.setTriggerEnabled(paused, false);
  const json = () => db.all("SELECT * FROM trigger_events ORDER BY trigger_id");
  const original = json();
  db.run("DELETE FROM report_rule_upgrades");
  const fresh = add({ kind: "report", status: "gave_up" }).id;
  const notices = () => db.all<{ text: string }>("SELECT text FROM messages WHERE meta->>'$.source'='report_upgrade'");
  const recover = () => { ledger.close(); ledger = open(); ledger.recoverAfterRestart(); };
  db.exec(`CREATE TEMP TRIGGER crash BEFORE INSERT ON messages WHEN NEW.meta->>'$.source'='report_upgrade'
    BEGIN SELECT RAISE(ABORT,'simulated failure'); END`);
  expect(recover).toThrow("simulated failure");
  expect(show(old).trigger.enabled).toBe(true);
  db.exec("DROP TRIGGER crash");
  recover();
  expect(json().slice(0, original.length)).toEqual(original);
  expect(notices()).toHaveLength(1);
  expect(notices()[0]!.text).toContain(`#${old}，`);
  expect(notices()[0]!.text).not.toContain(`#${paused}`);
  for (const id of [all, fresh, review, serial]) expect(show(id).trigger.enabled).toBe(true);
  for (const id of [old, paused]) expect(show(id).trigger.enabled).toBe(false);
  ledger.setTriggerEnabled(old, true);
  hub("trigger.edit", { triggerId: old, event: { kind: "report", status: "problem" } });
  ledger.setTriggerEnabled(paused, true);
  recover();
  expect(show(old).trigger).toMatchObject({ enabled: true, event: { status: "problem" } });
  expect(show(paused).trigger.enabled).toBe(true);
  expect(notices()).toHaveLength(1);
  ledger.removeTrigger(old);
  expect(db.get("SELECT 1 FROM report_rule_upgrades WHERE trigger_id=?", old)).toBeUndefined();
});

it("keeps an upgrade notice pending until the PM has an active seat", () => {
  const id = add({ kind: "report", status: "problem" }).id;
  db.run("DELETE FROM report_rule_upgrades");
  const state = () => db.get("SELECT pending FROM report_rule_upgrades WHERE trigger_id=?", id);
  const recover = () => { ledger.close(); ledger = open(); ledger.recoverAfterRestart(); };
  const status = db.get<{ status: string }>("SELECT status FROM agent_sessions WHERE id=?", session)!.status;
  db.run("UPDATE agent_sessions SET status='ended' WHERE id=?", session);
  recover();
  expect(state()).toEqual({ pending: 1 });
  expect(db.get("SELECT enabled FROM triggers WHERE id=?", id)).toEqual({ enabled: 0 });
  db.run("UPDATE agent_sessions SET status=? WHERE id=?", status, session);
  ledger.archivePm(pmId);
  recover();
  expect(state()).toEqual({ pending: 1 });
  ledger.unarchivePm(pmId);
  recover();
  expect(state()).toEqual({ pending: 0 });
});
