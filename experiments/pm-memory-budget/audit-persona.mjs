#!/usr/bin/env node
import { readFileSync } from "node:fs";

export const BUDGET_BYTES = 6 * 1024;
export const ENTRY_CAP_BYTES = 512;
export const REVIEW_HORIZON_DAYS = 30;

const KINDS = new Set(["user", "feedback", "project", "reference"]);
const ENTRY = /^- \[([a-z]+)(?:\s+(\d{4}-\d{2}-\d{2}))?\]\s/;
const DAY_MS = 86_400_000;
const bytesOf = (s) => Buffer.byteLength(s, "utf8");

export function parsePersona(text) {
  const entries = [];
  let current = null;
  text.split("\n").forEach((line, i) => {
    const m = line.match(ENTRY);
    if (m && KINDS.has(m[1])) {
      current = { line: i + 1, kind: m[1], reviewBy: m[2] ?? null, text: line };
      entries.push(current);
    } else if (current && line.trim() !== "" && !line.startsWith("#")) {
      current.text += `\n${line}`;
    } else {
      current = null;
    }
  });
  return { bytes: bytesOf(text), entries };
}

export function auditPersona(text, today) {
  const doc = parsePersona(text);
  const findings = [];
  if (doc.bytes > BUDGET_BYTES) findings.push({ kind: "over_budget", bytes: doc.bytes, cap: BUDGET_BYTES });
  const todayMs = Date.parse(today);
  for (const e of doc.entries) {
    const bytes = bytesOf(e.text);
    if (bytes > ENTRY_CAP_BYTES) findings.push({ kind: "entry_too_long", line: e.line, bytes, cap: ENTRY_CAP_BYTES });
    if (e.kind !== "project") continue;
    if (e.reviewBy === null) {
      findings.push({ kind: "project_missing_review_date", line: e.line });
      continue;
    }
    const due = Date.parse(e.reviewBy);
    if (due - todayMs > REVIEW_HORIZON_DAYS * DAY_MS) findings.push({ kind: "review_date_too_far", line: e.line, reviewBy: e.reviewBy });
    if (due <= todayMs) findings.push({ kind: "review_due", line: e.line, reviewBy: e.reviewBy });
  }
  return { bytes: doc.bytes, entries: doc.entries.length, findings };
}

function selfTest() {
  const ok = "- [user] Prefers short replies.\n- [project 2026-12-10] Release freeze until the demo.\n";
  const assert = (cond, msg) => { if (!cond) throw new Error(`self-test failed: ${msg}`); };
  assert(auditPersona(ok, "2026-12-01").findings.length === 0, "compliant persona passes");
  assert(auditPersona(ok, "2026-12-10").findings.some((f) => f.kind === "review_due"), "due date fires on the day");
  assert(auditPersona("- [project] Ship v1.\n", "2026-12-01").findings[0].kind === "project_missing_review_date", "undated project entry");
  assert(auditPersona("- [project 2027-06-01] Far.\n", "2026-12-01").findings[0].kind === "review_date_too_far", "horizon cap");
  assert(auditPersona(`- [feedback] ${"x".repeat(600)}\n`, "2026-12-01").findings[0].kind === "entry_too_long", "entry cap");
  assert(auditPersona(`${"- [user] y\n".repeat(700)}`, "2026-12-01").findings[0].kind === "over_budget", "total budget");
  assert(auditPersona("- [user] 偏好：短回复。\n  第二行仍属于同一条。\n", "2026-12-01").entries === 1, "continuation lines join the entry");
  console.log("self-test passed");
}

const [, , file, today] = process.argv;
if (file === "--self-test") selfTest();
else if (file) console.log(JSON.stringify(auditPersona(readFileSync(file, "utf8"), today ?? new Date().toISOString().slice(0, 10)), null, 2));
