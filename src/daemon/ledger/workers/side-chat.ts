// Invariant: side_chat Workers are always workspace='main', readonly=true, excluded from task timers and PM agenda, and never write host state.
import { mkdirSync } from "node:fs";
import type { Attachment } from "../../../shared/attachments.ts";
import type { AgentSessionRow, ConversationId, PmId } from "../../../shared/domain.ts";
import type { HubResult } from "../../../shared/hub.ts";
import type {
  DraftSideChatSummaryResponse,
  RenameSideChatRequest,
  RenameSideChatResponse,
  ReturnSideChatRequest,
  ReturnSideChatResponse,
  StartSideChatRequest,
  StartSideChatResponse,
} from "../../../shared/side-chat.ts";
import { MAX_OPEN_SIDE_CHATS_PER_PM, SIDE_CHAT_MAX_RETURNS_PER_SESSION, SIDE_CHAT_RETURN_MAX_CHARS } from "../../../shared/limits.ts";
import { deriveSideChatTitleFromMessage, formatSideChatReturnText, SIDE_CHAT_DEFAULT_TITLE, validateSideChatReturnSummary } from "../../../shared/side-chat.ts";
import { isAgentVendor } from "../../../shared/vendors.ts";
import { checkReadonlyWorkerSandbox } from "../../driver/kernel-readonly.ts";
import { fail, type Pending } from "../context.ts";
import type { WorkerDbRow } from "../rows.ts";
import { insertWorkerRowsIn, insertWorkerSessionIn } from "./create.ts";
import { sideChatKindOfSession } from "./kind.ts";
import { endWorkerIn } from "./lifecycle.ts";
import { insertLine } from "./lines.ts";
import { status } from "./queries.ts";
import type { Db } from "../../store/index.ts";
import type { WorkersCtx } from "./types.ts";

export interface StartSideChatLedgerInput extends Omit<StartSideChatRequest, "attachmentIds"> {
  pmId: PmId;
  attachments?: Attachment[];
}

export interface ReturnSideChatLedgerInput extends ReturnSideChatRequest {
  conversationId: ConversationId;
}

function sideWorker(db: Db, id: ConversationId): WorkerDbRow {
  const row = db.get<WorkerDbRow>(
    "SELECT w.*, NULL AS role_id, NULL AS role_revision FROM workers w JOIN worker_side_chats s ON s.worker_id = w.id WHERE w.worker_conversation_id = ?",
    id,
  );
  if (!row) throw fail("not_found", "Side chat not found");
  return row;
}

function assertOpen(w: WorkersCtx, worker: WorkerDbRow) {
  w.persona.assertPmNotArchived(worker.pm_id);
  if (worker.status === "ended") throw fail("conflict", "Side chat has ended");
}

function publishTitle(p: Pending, row: WorkerDbRow, title: string) {
  p.changes.push({ type: "conversation.created", data: { workerId: row.id, workerKind: "side_chat", conversation: {
    id: row.worker_conversation_id, kind: "worker", pmId: row.pm_id, projectId: row.project_id, title, createdAt: row.created_at,
  } } });
}

export function startSideChatIn(w: WorkersCtx, p: Pending, input: StartSideChatLedgerInput): StartSideChatResponse {
  const { pmId, clientId } = input;
  w.persona.assertPmNotArchived(pmId);
  const previous = w.db.get<StartSideChatResponse>(
    "SELECT w.id AS workerId, w.worker_conversation_id AS conversationId FROM workers w JOIN worker_side_chats s ON s.worker_id = w.id WHERE s.pm_id = ? AND s.client_id = ?", pmId, clientId,
  );
  if (previous) {
    const initialMessageId = w.messages.postedUserMessageId(previous.conversationId, clientId);
    return initialMessageId === undefined ? previous : { ...previous, initialMessageId };
  }
  const project = w.projects.activeProjectOf(pmId);
  const pmConversationId = project?.conversation_id ?? w.persona.privateConversation(pmId)?.id;
  if (pmConversationId === undefined) throw fail("conflict", "PM conversation unavailable");
  const count = w.db.get<{ n: number }>("SELECT count(*) AS n FROM worker_side_chats s JOIN workers w ON w.id = s.worker_id WHERE s.pm_id = ? AND w.status = 'open'", pmId)!.n;
  if (count >= MAX_OPEN_SIDE_CHATS_PER_PM) throw fail("conflict", "End an open side chat first");
  const source = w.sessions.currentSession(pmConversationId);
  if (!source || !isAgentVendor(source.vendor)) throw fail("conflict", "PM session unavailable");
  const sandbox = checkReadonlyWorkerSandbox({ vendor: source.vendor, platform: w.options.platform,
    osSandboxed: w.ctx.osSandboxed(), readonlyKernelSandboxed: w.ctx.readonlyKernelSandboxed() });
  if (!sandbox.ok) throw fail("conflict", sandbox.message);
  const title = deriveSideChatTitleFromMessage(input.title || input.initialText || "");
  const worker = insertWorkerRowsIn(w, p, {
    kind: "side_chat",
    pmId,
    pmConversationId,
    project,
    title,
    model: source.model,
    effort: source.effort,
  });
  const conversationId = worker.worker_conversation_id;
  w.db.run(`INSERT INTO worker_side_chats(worker_id, pm_id, client_id, source_session_id, fork_cut_message_id, created_at)
    VALUES (?, ?, ?, ?, (SELECT coalesce(max(id),0) FROM messages WHERE conversation_id = ?), ?)`, worker.id, pmId, clientId, source.id, pmConversationId, w.now());
  const card = project === null ? null : w.projects.projectCard(project);
  const sideChatHomeDir = w.options.sideChatHomeDir;
  if (card === null) p.after.push(() => mkdirSync(sideChatHomeDir, { recursive: true, mode: 0o700 }));
  insertWorkerSessionIn(w, p, worker, {
    cwd: card?.mainFolder ?? sideChatHomeDir,
    addDirs: card?.otherFolders ?? [],
  }, { ...source, vendor: source.vendor });
  const first = input.initialText?.trim() || input.attachments?.length ? w.messages.postUserMessageIn(p, {
    conversationId, clientId, text: input.initialText ?? "", ...(input.attachments ? { attachments: input.attachments } : {}),
  }) : undefined;
  return { conversationId, workerId: worker.id, ...(first ? { initialMessageId: first.messageId } : {}) };
}

export function draftSideChatSummary(w: WorkersCtx, conversationId: ConversationId): DraftSideChatSummaryResponse {
  const worker = sideWorker(w.db, conversationId);
  assertOpen(w, worker);
  const rows = w.db.all<{ id: number; text: string }>(
    `SELECT id, substr(text, 1, ?) AS text FROM messages WHERE conversation_id = ? AND kind = 'text' AND sender IN ('agent','user')
      AND id > (SELECT coalesce(max(through_message_id), 0) FROM worker_side_chat_returns WHERE worker_id = ?)
      ORDER BY id DESC LIMIT 2`, SIDE_CHAT_RETURN_MAX_CHARS, conversationId, worker.id);
  return { summary: [...rows.map(r => r.text).reverse().join("\n\n")].slice(-SIDE_CHAT_RETURN_MAX_CHARS).join(""), throughMessageId: rows[0]?.id ?? 0 };
}

export function returnSideChatToPmIn(w: WorkersCtx, p: Pending, input: ReturnSideChatLedgerInput): ReturnSideChatResponse {
  const worker = sideWorker(w.db, input.conversationId);
  const prior = w.db.get<{ returnId: number; pmMessageId: number; ended: number | null }>(
    `SELECT r.id AS returnId, r.pm_message_id AS pmMessageId, CASE WHEN json_valid(m.meta) THEN json_extract(m.meta, '$.endAfterSend') END AS ended
      FROM worker_side_chat_returns r JOIN messages m ON m.id = r.pm_message_id WHERE r.worker_id = ? AND r.client_id = ?`, worker.id, input.clientId);
  if (prior) return { ...prior, ended: Boolean(prior.ended) };
  assertOpen(w, worker);
  const checked = validateSideChatReturnSummary(input.summary);
  if (!checked.ok) throw fail("invalid", checked.error);
  const count = w.db.get<{ n: number }>("SELECT count(*) AS n FROM worker_side_chat_returns WHERE worker_id = ?", worker.id)!.n;
  if (count >= SIDE_CHAT_MAX_RETURNS_PER_SESSION) throw fail("conflict", "Side chat return limit reached");
  const ended = input.endAfterSend !== false;
  const latest = draftSideChatSummary(w, input.conversationId).throughMessageId;
  const throughMessageId = input.throughMessageId ?? latest;
  if (throughMessageId !== 0 && !w.db.get("SELECT 1 FROM messages WHERE conversation_id = ? AND id = ? AND kind = 'text' AND sender IN ('agent','user')", input.conversationId, throughMessageId)) {
    throw fail("invalid", "Invalid side chat summary position");
  }
  const pmMessageId = insertLine(w, p, worker, {
    event: "side_chat_returned", endAfterSend: ended, status: null, summary: checked.text, turnMessageId: count + 1,
    deliver: formatSideChatReturnText({ workerId: worker.id, title: worker.title, summary: checked.text }),
  })!;
  const returnId = pmMessageId;
  w.db.run(`INSERT INTO worker_side_chat_returns(id,worker_id,client_id,through_message_id,pm_message_id)
    VALUES (?,?,?,?,?)`, returnId, worker.id, input.clientId, throughMessageId, pmMessageId);
  if (ended) endWorkerIn(w, p, worker, { notifyGraph: false });
  return { returnId, pmMessageId, ended };
}

export function renameSideChatIn(w: WorkersCtx, p: Pending, conversationId: ConversationId, title: RenameSideChatRequest["title"]): RenameSideChatResponse {
  const worker = sideWorker(w.db, conversationId);
  assertOpen(w, worker);
  title = title.trim();
  if (!title || deriveSideChatTitleFromMessage(title) !== title) throw fail("invalid", "Enter a short single-line title");
  w.db.run("UPDATE workers SET title = ?, updated_at = ? WHERE id = ?", title, w.now(), worker.id);
  w.db.run("UPDATE conversations SET title = ? WHERE id = ?", title, conversationId);
  publishTitle(p, worker, title);
  return { conversationId, title };
}

export function maybeAutoTitleSideChatIn(w: WorkersCtx, p: Pending, id: ConversationId, text: string): void {
  if (!text.trim() || !w.db.get(`SELECT 1 FROM workers w JOIN worker_side_chats s ON s.worker_id = w.id WHERE w.worker_conversation_id = ? AND w.title = ?
    AND NOT EXISTS (SELECT 1 FROM messages WHERE conversation_id = ? AND sender = 'user' LIMIT 1 OFFSET 1)`, id, SIDE_CHAT_DEFAULT_TITLE, id)) return;
  renameSideChatIn(w, p, id, deriveSideChatTitleFromMessage(text));
}

export function sideChatHubStatus(w: WorkersCtx, caller: AgentSessionRow): HubResult<"status"> {
  const result = status(w, caller);
  if (result.data.role !== "worker") throw fail("forbidden", "Worker session required");
  return { text: `你是项目经理“${result.data.pm.name}”的只读侧聊分身。`, data: { ...result.data, worker: { ...result.data.worker, kind: "side_chat" } } };
}

export function createSideChatOperations(w: WorkersCtx) {
  return {
    autoTitleIn: (p: Pending, id: ConversationId, text: string) => maybeAutoTitleSideChatIn(w, p, id, text),
    status: (s: AgentSessionRow) => sideChatHubStatus(w, s),
    api: {
      sessionWorkerKind: (sessionId: number) => sideChatKindOfSession(w.db, sessionId),
      startSideChat: (input: StartSideChatLedgerInput) => w.write(p => startSideChatIn(w, p, input)),
      draftSideChatSummary: (id: ConversationId) => draftSideChatSummary(w, id),
      returnSideChatToPm: (input: ReturnSideChatLedgerInput) => w.write(p => returnSideChatToPmIn(w, p, input)),
      renameSideChat: (id: ConversationId, title: string) => w.write(p => renameSideChatIn(w, p, id, title)),
    },
  };
}
