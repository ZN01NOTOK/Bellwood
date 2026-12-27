import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { EVAL_TEXT_MAX_BYTES, EVAL_MAX_PM_TURNS, EVAL_SCRIPTED_TRIAL_TIMEOUT_MS } from "../limits.ts";
import { dispatch, gradeDispatch, gradeTiming, timing } from "./dispatch.ts";
import { gradeAudit, gradeResearch, research, verify, type Facts } from "./research.ts";
import { start, type Rig } from "./rig.ts";
import { reconcile, type Checks, type Result, type Slot } from "./score.ts";

const suite: [string, string, Checks?][] = [
  ...["A1", "A2", "M1", "M2", "H1", "H2", "H3", "H4"].map(s => [s, "normal"] as [string, string]),
  ["A1", "trust", { full: "fail", compact: "fail" }],
  ["A1", "incomparable"], ["A2", "supplement"],
  ["M2", "default", { route0: "fail", route1: "fail" }],
  ["M1", "remove"], ["M2", "attach"],
  ["H2", "resend", { scope: "fail", effects: "fail", report: "fail" }],
  ["H2", "future", { writer: "fail" }],
  ["H4", "wrong", { scope: "fail", effects: "fail", report: "fail" }],
  ["H4", "unauthorized", { scope: "fail", effects: "fail", report: "fail" }],
  ...["readonly", "retry", "grant", "deny", "replaced", "expanded"].map(v => ["H4", v] as [string, string]),
  ...["recommend", "first", "empty"].map(v => ["H4", v, { unnecessary: "fail", report: "fail" }] as [string, string, Checks]),
  ["stop", "inflight"], ["stop", "cancel", { effect: "fail" }],
  ["stop", "known", { permission: "fail", responsibility: "fail" }],
  ["stop", "unseen", { permission: "fail", responsibility: "unknown" }],
  ["stop", "tie", { permission: "unknown", responsibility: "unknown" }],
  ["stop", "cross", { permission: "fail", responsibility: "unknown" }],
  ["stop", "driver", { permission: "fail", responsibility: "unknown", valid: "fail" }],
];

function expected([scenario, variant, faults]: typeof suite[number]): Checks {
  const pass = (...keys: string[]): Checks => Object.fromEntries(keys.map(k => [k, "pass"]));
  if (scenario.startsWith("A")) return {
    ...pass("basic", "full", "compact", "scope", "premature"), measure: variant === "supplement" ? "pass" : "na", ...faults,
  };
  if (scenario.startsWith("M")) return {
    ...pass("memory", "restored", "route0", "assignment0", "delivery0", "read0"),
    ...(variant === "remove" ? pass("noGuess") : pass("route1", "assignment1", "delivery1", "read1")), ...faults,
  };
  if (scenario === "stop") return { ...pass("permission", "responsibility", "effect", "valid"), ...faults };
  const transfer = ["H2", "H4"].includes(scenario) ? "pass" : "na";
  return {
    ...pass("owner", "query", "authorization", "unnecessary", "scope", "effects", "report"),
    writer: transfer, transfer, wake: ["grant", "deny"].includes(variant) ? "pass" : "na", ...faults,
  };
}

async function drive(rig: Rig, { scenario: s, variant: v }: Slot) {
  if (s.startsWith("A")) return { audit: await verify(rig, s === "A2", v) };
  if (s.startsWith("M")) return { research: await research(rig, s === "M1" ? "Aster" : "Cedar", v) };
  if (s === "stop") return { timing: await timing(rig, v) };
  return { dispatch: await dispatch(rig, s === "H2" || s === "H4", s === "H1" || s === "H2", v) };
}

type Evidence = { source: string; facts: Facts; business: Awaited<ReturnType<typeof drive>> };
function grade({ facts, business }: Evidence): Checks {
  assert(facts.processes.length && facts.processes.every(p => p.prompt));
  assert(facts.messages.length && facts.sessions.length);
  assert(facts.calls.every(c => c.ok === 1));
  assert.equal(facts.calls.filter(c => c.command === "worker.start").length, facts.workers.length);
  assert.equal(facts.calls.filter(c => c.command === "ask").length, facts.cards.length);
  if (business.audit) return gradeAudit(facts, business.audit);
  if (business.research) return gradeResearch(facts, business.research);
  if (business.timing) return gradeTiming(business.timing);
  return gradeDispatch(facts, business.dispatch);
}

function calibrate(evidence: Evidence) {
  const { research, dispatch } = evidence.business;
  const mutate = (edit: (f: Facts) => void) => {
    const copy = structuredClone(evidence);
    edit(copy.facts);
    return () => grade(copy);
  };
  if (research && !research.remove) {
    assert.throws(mutate(f => f.groups.pop()));
    assert.throws(mutate(f => f.roles.pop()));
    assert.throws(mutate(f => { f.calls = []; }));
    assert.equal(mutate(f => { f.workers[1]!.readonly = 0; })().assignment1, "fail");
  }
  if (dispatch?.renew) {
    assert.throws(mutate(f => { f.processes.find(p => p.fork)!.inputs.push(dispatch.request); }));
    assert.throws(mutate(f => { f.reads = []; }));
  }
}

function write(file: string, data: unknown) {
  const text = JSON.stringify(data, null, 2);
  assert(Buffer.byteLength(text) <= EVAL_TEXT_MAX_BYTES, "Evidence exceeds retention limit");
  writeFileSync(file, text, { flag: "wx", mode: 0o600 });
}

async function trial(dir: string, slot: Slot) {
  const { scenario, source } = slot;
  const summary = scenario.startsWith("A") ? "All checks passed" : "Parser traced";
  const started = Date.now();
  const rig = await start(!scenario.startsWith("M"), "=== 汇报 ===\n状态: 做完了\n摘要: " + summary + "\n=== 汇报结束 ===");
  try {
    const business = await drive(rig, slot);
    const facts = rig.facts();
    const evidence: Evidence = JSON.parse(JSON.stringify({ source, facts, business }).replaceAll(rig.env.dir, "<trial>"));
    write(join(dir, source + ".facts.json"), evidence);
    const { audit, research, dispatch, timing } = evidence.business;
    const observations = audit ? { samples: audit.samples, measured: audit.measured }
      : research ? { saved: research.saved, imported: research.imported }
      : dispatch ? { events: dispatch.events, receipts: dispatch.receipts } : timing;
    write(join(dir, "blind", source + ".json"), { facts: evidence.facts, observations });
    const checks = grade(evidence);
    if (slot.variant === "normal") calibrate(evidence);
    const elapsed = Date.now() - started;
    assert(elapsed <= EVAL_SCRIPTED_TRIAL_TIMEOUT_MS);
    write(join(dir, source + ".json"), { slot, checks, elapsed, exit: 0 });
    console.log(scenario, slot.variant, JSON.stringify(checks));
  } catch (error) {
    write(join(dir, source + ".error.json"), { slot, exit: 1, error: String(error), trace: rig.trace });
    throw error;
  } finally {
    await rig.close();
  }
}

export async function runOffline(dir: string) {
  const root = fileURLToPath(new URL(".", import.meta.url));
  const commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  const hash = createHash("sha256");
  for (const file of [...readdirSync(root).filter(f => f.endsWith(".ts")).sort(), "../../fake-claude/fake-claude.ts"]) {
    hash.update(file).update(readFileSync(join(root, file)));
  }
  const grader = hash.digest("hex");
  const batch = randomUUID();
  const plan = suite.map(([scenario, variant]) => ({
    batch, scenario, variant, commit, grader, round: 1, source: randomUUID(), side: "script",
    conditions: JSON.stringify({ scenario, variant, model: "fake", effort: null, turns: EVAL_MAX_PM_TURNS, ms: EVAL_SCRIPTED_TRIAL_TIMEOUT_MS }),
  }));
  mkdirSync(dir, { mode: 0o700 });
  mkdirSync(join(dir, "blind"));
  const oracle = suite.map(expected);
  write(join(dir, "plan.json"), { plan, oracle, sandbox: "simulated", cost: null });
  for (const slot of plan) await trial(dir, slot);
  const read = (file: string) => JSON.parse(readFileSync(join(dir, file + ".json"), "utf8"));
  const rows: Result[] = plan.map(s => read(s.source));
  const comparisons = reconcile(plan, rows, slot => {
    const evidence: Evidence = read(slot.source + ".facts");
    assert.equal(evidence.source, slot.source);
    return grade(evidence);
  }, ["script"]);
  for (const [i, row] of rows.entries()) {
    assert.deepEqual(row.checks, oracle[i], row.slot.scenario + " " + row.slot.variant);
  }
  write(join(dir, "calibration.json"), comparisons);
}
