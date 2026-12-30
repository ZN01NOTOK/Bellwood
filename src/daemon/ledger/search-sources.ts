import type { HubSearchHit } from "../../shared/hub.ts";
import type { Db } from "../store/index.ts";
import type { MessageDbRow } from "./rows.ts";
import { searchChatPage } from "./search-chat.ts";
import type { KeywordWindow, Reader } from "./search-cursor.ts";
import { answerRow, locator, replyPosition, scan, type Locate } from "./search-timeline.ts";
import { tasks, workerMessages } from "./search-workers.ts";

export type Ref = { worker: number; id: number; field: string };
export type Source = Document | { hint: true; text: string };
export type Document = {
  ref: Ref;
  text: string;
  anchor: number;
  floating?: true;
  hit: HubSearchHit;
};

function* chat(db: Db, reader: Reader, state: KeywordWindow, rows: MessageDbRow[], locate: Locate | number) {
  const owner = state.scope === "user";
  for (const row of searchChatPage(db, rows, reader.access)) {
    if (row.original) continue;
    const { id, answer } = row;
    if (!owner || row.userText) {
      yield {
        ref: { worker: 0, id, field: "body" }, anchor: id, text: row.text,
        hit: { kind: "message", messageId: id, where: row.where, label: row.label, createdAt: row.createdAt, snippet: "" },
      } satisfies Document;
    }
    if (owner && reader.access !== "side_chat") {
      const words = answer?.by === "unknown" ? answer.words : row.noticeId === id ? row.text : undefined;
      if (words) yield { hint: true as const, text: words };
    }
    if (!answer || (owner && (answer.by !== "user" || !answer.words))) continue;
    const reply = answerRow(row, owner);
    yield {
      ref: { worker: 0, id, field: "answer" }, anchor: (yield* replyPosition(row, locate))[0],
      ...(answer.anchor === undefined && answer.at !== undefined && { floating: true as const }),
      text: reply.text,
      hit: { kind: "message", messageId: id, where: reply.where, label: answer.label, createdAt: reply.createdAt, answer: true, snippet: "" },
    } satisfies Document;
  }
}

function* workers(db: Db, reader: Reader, state: KeywordWindow, ref?: Ref) {
  for (const w of tasks(db, reader.conversation, state.worker, reader.project, ref?.worker)) {
    const base = { kind: "worker" as const, workerId: w.id, title: w.title, status: w.status === "ended" ? "已收工" : "进行中", snippet: "" };
    for (const field of ["title", "task"] as const) {
      yield {
        ref: { worker: w.id, id: 0, field }, anchor: 0, text: w[field],
        hit: { ...base, where: field, createdAt: w.created_at },
      } satisfies Document;
    }
    if (ref?.id === 0) return;
    for (const msg of workerMessages(db, w.id, reader.access !== "side_chat", state.ceiling, ref?.id)) {
      if (!msg) {
        yield;
        continue;
      }
      const { id, report, at } = msg;
      for (const field of ["body", "direct"] as const) {
        const text = msg[field];
        if (text) yield {
          ref: { worker: w.id, id, field }, anchor: id, text,
          hit: { ...base, where: field === "body" ? "report" : field, createdAt: at, messageId: id, ...(report !== null && { report }) },
        } satisfies Document;
      }
    }
  }
}

export function* sources(db: Db, reader: Reader, state: KeywordWindow, after?: number): Generator<Source | undefined> {
  if (state.scope !== "workers") {
    const first = (after ?? 0) + 1;
    const locate = locator(db, reader.conversation, state.ceiling);
    for (const rows of scan(db, reader, first, state.ceiling, false, first, state.scope === "user")) {
      yield* chat(db, reader, state, rows, locate);
      yield;
    }
  }
  if (after === undefined && (state.scope === "workers" || state.scope === "all")) yield* workers(db, reader, state);
}

export function* current(db: Db, reader: Reader, state: KeywordWindow, ref: Ref & { anchor: number }): Generator<void, Document | undefined> {
  const rows = ref.worker ? workers(db, reader, state, ref) : chat(db, reader, state, db.all<MessageDbRow>(
    "SELECT * FROM messages WHERE conversation_id=? AND id=?", reader.conversation, ref.id), ref.anchor);
  for (const doc of rows) {
    if (doc && !("hint" in doc) && doc.ref.field === ref.field && doc.ref.id === ref.id) return doc;
    yield;
  }
}
