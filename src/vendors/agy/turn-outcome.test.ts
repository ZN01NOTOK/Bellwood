import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { AGY_ERROR_STEP_TYPE } from "./limits.ts";
import {
  classifyAgyStandaloneReply,
  createAgyPromptOutcomeWatch,
  extractAgyStepErrorText,
  readAgyTrajectoryTurnError,
} from "./turn-outcome.ts";

const cleanupDirs: string[] = [];

afterEach(() => {
  for (const dir of cleanupDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  cleanupDirs.push(dir);
  return dir;
}

function lenField(fieldNumber: number, payload: Buffer): Buffer {
  return Buffer.concat([Buffer.from([(fieldNumber << 3) | 2, payload.length]), payload]);
}

describe("agy turn-outcome helpers", () => {
  it("classifies anchored standalone agy error frames and rejects conversational prose", () => {
    expect(classifyAgyStandaloneReply("⚠ UNAUTHENTICATED (code 401): OAuth token expired")).toEqual({
      subtype: "auth_required",
      message: "⚠ UNAUTHENTICATED (code 401): OAuth token expired",
    });
    expect(
      classifyAgyStandaloneReply(
        "⚠️ agent executor error: Error 403, Message: account restricted, Status: PERMISSION_DENIED",
      ),
    ).toMatchObject({ subtype: "account_blocked" });
    expect(classifyAgyStandaloneReply("⚠ failed to construct executor: INVALID_THINKING_SIGNATURE")).toMatchObject({
      subtype: "session_poisoned",
    });
    expect(classifyAgyStandaloneReply("Failed to rebuild agent: corrupted thought signature")).toMatchObject({
      subtype: "session_poisoned",
    });
    expect(classifyAgyStandaloneReply("⚠️ PERMISSION_DENIED: VALIDATION_REQUIRED")).toMatchObject({
      subtype: "account_blocked",
    });
    expect(classifyAgyStandaloneReply("The command returned Error 403 PERMISSION_DENIED.")).toBeNull();
    expect(classifyAgyStandaloneReply("See this output:\n\n⚠ agent executor error: Error 403")).toBeNull();
    expect(
      classifyAgyStandaloneReply("⚠ agent executor error: Error 403\n\nHere is how to fix it."),
    ).toBeNull();
  });

  it("extracts strings from protobuf blobs containing null bytes and skips fixed fields cleanly", () => {
    const inner = Buffer.concat([
      Buffer.from([0x08, 0x00]),
      Buffer.from([0x11, 0, 0, 0, 0, 0, 0, 0, 0]),
      Buffer.from([0x1d, 0, 0, 0, 0]),
      lenField(4, Buffer.from("Error 403 VALIDATION_REQUIRED", "utf8")),
    ]);
    const outer = lenField(1, inner);
    expect(extractAgyStepErrorText(outer, Buffer.from("Error 403 VALIDATION_REQUIRED", "utf8"))).toBe(
      "Error 403 VALIDATION_REQUIRED",
    );

    const rawWithNull = Buffer.concat([Buffer.from([0xff, 0x00, 0x01, 0x00]), Buffer.from("INVALID_THINKING_SIGNATURE", "utf8")]);
    expect(extractAgyStepErrorText(rawWithNull, null)).toContain("INVALID_THINKING_SIGNATURE");
  });

  it("reads only steps added after baseline and ignores non-error trailing steps or unsafe session ids", async () => {
    const home = tempDir("agy-outcome-watch-");
    const convDir = join(home, ".gemini", "antigravity-cli", "conversations");
    mkdirSync(convDir, { recursive: true });
    const sessionId = "sess-valid-1";
    const dbPath = join(convDir, `${sessionId}.db`);
    const db = new DatabaseSync(dbPath);
    db.exec(
      "CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer NOT NULL DEFAULT 0, status integer NOT NULL DEFAULT 0, error_details blob, step_payload blob)",
    );
    db.prepare("INSERT INTO steps (idx, step_type, error_details, step_payload) VALUES (?, ?, ?, ?)").run(
      0,
      AGY_ERROR_STEP_TYPE,
      Buffer.from("Error 403 PERMISSION_DENIED", "utf8"),
      null,
    );
    db.close();

    const watch = createAgyPromptOutcomeWatch(home);
    expect(watch({ sessionId: "../escape" })).toBeNull();

    const checkNoNew = watch({ sessionId })!;
    expect(await checkNoNew({ stopReason: "end_turn" })).toBeNull();

    const checkWithError = watch({ sessionId })!;
    const db2 = new DatabaseSync(dbPath);
    db2.prepare("INSERT INTO steps (idx, step_type, error_details, step_payload) VALUES (?, ?, ?, ?)").run(
      1,
      AGY_ERROR_STEP_TYPE,
      Buffer.from("Error 401 UNAUTHENTICATED", "utf8"),
      null,
    );
    db2.close();
    expect(await checkWithError({ stopReason: "end_turn" })).toMatchObject({ subtype: "auth_required" });

    expect(readAgyTrajectoryTurnError(join(convDir, "missing.db"), -1)).toBeNull();
  });
});
