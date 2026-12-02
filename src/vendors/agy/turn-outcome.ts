import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { classifyTurnErrorMessage } from "../../daemon/driver/base-driver.ts";
import { safeId } from "../../daemon/driver/transcript-files.ts";
import { truncateChars } from "../../shared/index.ts";
import type { AcpDriverConfig, AcpPromptOutcomeCheck } from "../_common/acp/index.ts";
import {
  AGY_ERROR_STEP_TYPE,
  AGY_STANDALONE_ERROR_MAX_CHARS,
  AGY_STEP_ERROR_MAX_CHARS,
  AGY_TURN_OUTCOME_DB_TIMEOUT_MS,
} from "./limits.ts";
import { agyCliDataDir, agyDataPaths } from "./paths.ts";

const AGY_QUOTA_NOTICE =
  /^⚠️?\s*(?:Individual|Third-party)\s+quota reached\.[^\n]{0,240}\bResets in\s+(?:\d+\s*[dhms])(?:\s*\d+\s*[dhms])*\.?$/u;
const AGY_UNAUTHENTICATED_NOTICE = /^⚠️?\s*UNAUTHENTICATED\b[^\n]{0,500}$/u;
const AGY_EXECUTOR_ERROR_NOTICE = /^⚠️?\s*(?:agent executor error|failed to construct executor)\s*:\s*[\s\S]+$/iu;
const AGY_REBUILD_FAILED_NOTICE = /^(?:⚠️?\s*)?Failed to rebuild agent\s*:[^\n]{1,500}$/iu;
const AGY_WARNING_STATUS_NOTICE =
  /^⚠️?\s*(?:PERMISSION_DENIED|RESOURCE_EXHAUSTED|INVALID_THINKING_SIGNATURE)\b[^\n]{0,500}$/u;

const PROTO_MAX_DEPTH = 8;
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

export function classifyAgyStandaloneReply(
  standaloneReply: string,
): { subtype: string; message: string } | null {
  const trimmed = standaloneReply.trim();
  if (trimmed === "" || trimmed.length > AGY_STANDALONE_ERROR_MAX_CHARS) return null;
  if (AGY_QUOTA_NOTICE.test(trimmed)) return { subtype: "quota_exceeded", message: standaloneReply };
  if (AGY_UNAUTHENTICATED_NOTICE.test(trimmed)) return { subtype: "auth_required", message: standaloneReply };
  if (AGY_REBUILD_FAILED_NOTICE.test(trimmed)) return { subtype: "session_poisoned", message: standaloneReply };
  if (AGY_WARNING_STATUS_NOTICE.test(trimmed)) {
    return classifyTurnErrorMessage("agy", standaloneReply, "error_during_execution");
  }
  if (!trimmed.includes("\n\n") && AGY_EXECUTOR_ERROR_NOTICE.test(trimmed)) {
    return classifyTurnErrorMessage("agy", standaloneReply, "error_during_execution");
  }
  return null;
}

function decodePrintableUtf8(bytes: Uint8Array): string | null {
  if (bytes.length === 0) return null;
  let text: string;
  try {
    text = UTF8_DECODER.decode(bytes);
  } catch {
    return null;
  }
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if ((code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) || code === 0x7f) {
      return null;
    }
  }
  const trimmed = text.trim();
  return trimmed.length >= 2 ? trimmed : null;
}

function readVarint(bytes: Uint8Array, start: number): { value: number; next: number } | null {
  let value = 0;
  let shift = 0;
  let i = start;
  while (i < bytes.length && shift <= 49) {
    const b = bytes[i++]!;
    value += (b & 0x7f) * 2 ** shift;
    if ((b & 0x80) === 0) return { value, next: i };
    shift += 7;
  }
  return null;
}

function parseProtobufStrings(bytes: Uint8Array, depth: number): { valid: boolean; strings: string[] } {
  if (depth > PROTO_MAX_DEPTH || bytes.length === 0) return { valid: false, strings: [] };
  const strings: string[] = [];
  let offset = 0;
  while (offset < bytes.length) {
    const tag = readVarint(bytes, offset);
    if (!tag) return { valid: false, strings: [] };
    offset = tag.next;
    const fieldNumber = Math.floor(tag.value / 8);
    const wireType = tag.value & 7;
    if (fieldNumber === 0) return { valid: false, strings: [] };
    if (wireType === 0) {
      const v = readVarint(bytes, offset);
      if (!v) return { valid: false, strings: [] };
      offset = v.next;
    } else if (wireType === 1) {
      if (offset + 8 > bytes.length) return { valid: false, strings: [] };
      offset += 8;
    } else if (wireType === 5) {
      if (offset + 4 > bytes.length) return { valid: false, strings: [] };
      offset += 4;
    } else if (wireType === 2) {
      const len = readVarint(bytes, offset);
      if (!len || len.next + len.value > bytes.length) return { valid: false, strings: [] };
      const sub = bytes.subarray(len.next, len.next + len.value);
      offset = len.next + len.value;
      const nested = parseProtobufStrings(sub, depth + 1);
      if (nested.valid && nested.strings.length > 0) {
        strings.push(...nested.strings);
      } else {
        const text = decodePrintableUtf8(sub);
        if (text !== null) strings.push(text);
      }
    } else {
      return { valid: false, strings: [] };
    }
  }
  return { valid: true, strings };
}

function scanPrintableRuns(bytes: Uint8Array): string[] {
  const out: string[] = [];
  let start = -1;
  for (let i = 0; i <= bytes.length; i++) {
    const b = i < bytes.length ? bytes[i]! : 0;
    const printable = (b >= 0x20 && b <= 0x7e) || b === 0x09 || b === 0x0a || b === 0x0d || b >= 0x80;
    if (printable && start < 0) start = i;
    else if (!printable && start >= 0) {
      if (i - start >= 4) {
        const text = decodePrintableUtf8(bytes.subarray(start, i));
        if (text !== null) out.push(text);
      }
      start = -1;
    }
  }
  return out;
}

function stringsFromBlob(raw: unknown): string[] {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    return trimmed === "" ? [] : [trimmed];
  }
  if (!(raw instanceof Uint8Array) || raw.length === 0) return [];
  const plain = decodePrintableUtf8(raw);
  if (plain !== null) return [plain];
  const parsed = parseProtobufStrings(raw, 0);
  if (parsed.valid && parsed.strings.length > 0) return parsed.strings;
  return scanPrintableRuns(raw);
}

export function extractAgyStepErrorText(errorDetails: unknown, stepPayload: unknown): string {
  const unique: string[] = [];
  for (const part of [...stringsFromBlob(errorDetails), ...stringsFromBlob(stepPayload)]) {
    if (unique.some((existing) => existing.includes(part))) continue;
    unique.push(part);
  }
  return truncateChars(unique.join(": "), AGY_STEP_ERROR_MAX_CHARS);
}

function readMaxStepIdx(dbPath: string): number {
  if (!existsSync(dbPath)) return -1;
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: AGY_TURN_OUTCOME_DB_TIMEOUT_MS });
    const row = db.prepare("SELECT COALESCE(MAX(idx), -1) AS max_idx FROM steps").get() as { max_idx?: unknown } | undefined;
    return typeof row?.max_idx === "number" && Number.isFinite(row.max_idx) ? row.max_idx : -1;
  } catch {
    return -1;
  } finally {
    try {
      db?.close();
    } catch {
    }
  }
}

export function readAgyTrajectoryTurnError(
  dbPath: string,
  baselineIdx: number,
): { subtype: string; message: string } | null {
  if (!existsSync(dbPath)) return null;
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: AGY_TURN_OUTCOME_DB_TIMEOUT_MS });
    const latest = db
      .prepare("SELECT idx, step_type, error_details, step_payload FROM steps WHERE idx > ? ORDER BY idx DESC LIMIT 1")
      .get(baselineIdx) as { step_type?: unknown; error_details?: unknown; step_payload?: unknown } | undefined;
    if (!latest || latest.step_type !== AGY_ERROR_STEP_TYPE) return null;
    const detail = extractAgyStepErrorText(latest.error_details, latest.step_payload);
    return classifyTurnErrorMessage(
      "agy",
      detail || "Antigravity stopped this turn because of an error",
      "error_during_execution",
    );
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
    }
  }
}

// agy ACP can resolve a failed turn with end_turn after appending an error step (step_type = 17) to conversations/<id>.db.
export function createAgyPromptOutcomeWatch(
  homeDir: string | (() => string),
): NonNullable<AcpDriverConfig["watchPromptOutcome"]> {
  return ({ sessionId }): AcpPromptOutcomeCheck | null => {
    if (!safeId(sessionId)) return null;
    const resolvedHome = typeof homeDir === "function" ? homeDir() : homeDir;
    const dbPath = agyDataPaths(agyCliDataDir(resolvedHome)).conversationDb(sessionId);
    const baselineIdx = readMaxStepIdx(dbPath);
    return async () => readAgyTrajectoryTurnError(dbPath, baselineIdx);
  };
}
