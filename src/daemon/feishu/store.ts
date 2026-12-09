import type { MessageId, PmId, RouterCommandId, RouterItemId } from "../../shared/domain.ts";
import type {
  FeishuAppId,
  FeishuBrandName,
  FeishuCardId,
  FeishuChatId,
  FeishuChatTarget,
  FeishuGuestTier,
  FeishuImageKey,
  FeishuMessageId,
  FeishuOpenId,
  FeishuTriggerMode,
} from "../../shared/feishu.ts";
import { isOneOf } from "../../shared/domain.ts";
import { FEISHU_TRIGGER_MODES, parseFeishuChatId, parseFeishuMessageId, resolveFeishuGuestTier } from "../../shared/feishu.ts";
import {
  FEISHU_DECISIONS_MAX_ROWS,
  FEISHU_INBOUND_CURSORS_MAX,
  FEISHU_PAGE_SIZE,
  FEISHU_POSTS_MAX_ROWS,
  FEISHU_ROUTER_EVENTS_MAX_ROWS,
  FEISHU_ROUTER_EVENTS_TTL_MS,
} from "../../shared/limits.ts";
import type { FeishuInboundCursorEntry } from "./inbound-checkpoint.ts";
import type { FeishuCardRef } from "./cards.ts";
import type { Db } from "../store/index.ts";
import { lookKey, parseLookKey, type SlimeLook } from "../../shared/slimes.ts";

export interface FeishuAppTombstone {
  disconnectedAt: number;
  dissolveChats: boolean;
}

export interface FeishuAppRecord {
  appId: FeishuAppId;
  brand: FeishuBrandName;
  botOpenId: FeishuOpenId;
  botName: string;
  ownerOpenId: FeishuOpenId | null;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface FeishuChatBinding {
  chatId: FeishuChatId;
  target: FeishuChatTarget | { kind: "pm"; pmId: null };
  name: string;
  label: string;
  avatarLook: SlimeLook | null;
  triggerMode: FeishuTriggerMode;
  guestTier: FeishuGuestTier;
  archivedAt: number | null;
  createdAt: number;
  lastMessageId: MessageId | null;
  lastRouterEventId: number | null;
}

export type FeishuPostRef =
  | { kind: "message"; messageId: MessageId; part: number }
  | { kind: "file"; messageId: MessageId; part: number }
  | { kind: "router_item"; itemId: RouterItemId }
  | { kind: "router_ask"; messageId: MessageId }
  | { kind: "router_file"; messageId: MessageId; part: number }
  | { kind: "router_command"; commandId: RouterCommandId; part?: number }
  | { kind: "chat_policy"; pmId: PmId }
  | { kind: "router_settings" };

export const FEISHU_POST_STATES = ["streaming", "final", "card_pending", "card_settled", "uploading"] as const;
export type FeishuPostState = (typeof FEISHU_POST_STATES)[number];

export interface FeishuPostRecord {
  ref: FeishuPostRef;
  chatId: FeishuChatId;
  messageId: FeishuMessageId;
  cardId: FeishuCardId | null;
  sequence: number;
  state: FeishuPostState;
  mediaKey: string | null;
  updatedAt: number;
}

export interface FeishuStore {
  app(): FeishuAppRecord | null;
  saveApp(
    input: { appId: FeishuAppId; brand: FeishuBrandName; botOpenId: FeishuOpenId; botName: string; ownerOpenId: FeishuOpenId | null },
    now: number,
  ): FeishuAppRecord;
  bindOwner(openId: FeishuOpenId, now: number): FeishuAppRecord;
  setEnabled(enabled: boolean, now: number): void;
  tombstone(): FeishuAppTombstone | null;
  saveTombstone(disconnectedAt: number, dissolveChats: boolean): void;
  clear(): void;

  chats(): FeishuChatBinding[];
  chatById(chatId: FeishuChatId): FeishuChatBinding | null;
  chatOfTarget(target: FeishuChatTarget): FeishuChatBinding | null;
  upsertChat(input: { chatId: FeishuChatId; target: FeishuChatTarget; name: string; label: string }, now: number): FeishuChatBinding;
  renameChat(chatId: FeishuChatId, name: string, label: string | null, now: number): void;
  setChatAvatar(chatId: FeishuChatId, look: SlimeLook, now: number): void;
  clearChatAvatars(look: SlimeLook, now: number): void;
  setChatPolicy(pmId: PmId, policy: { triggerMode?: FeishuTriggerMode; guestTier?: FeishuGuestTier }, now: number): FeishuChatBinding;
  setChatArchived(chatId: FeishuChatId, archivedAt: number, now: number): void;
  removeChat(chatId: FeishuChatId): void;
  advanceWatermark(chatId: FeishuChatId, mark: { messageId?: MessageId; routerEventId?: number }, now: number): void;

  ackRouterEvent(chatId: FeishuChatId, id: number, now: number): void;
  routerEventBacklog(after: number, keep: number): { skipped: number; lastSkippedId: number } | null;
  routerEventsAfter(
    after: number,
    limit: number,
  ): { id: number; item_id: RouterItemId | null; command_id: RouterCommandId | null; ask_message_id: MessageId | null }[];
  legacyInboundCursors(): FeishuInboundCursorEntry[];
  decision(ref: FeishuCardRef): { clientId: string; name: string } | null;
  saveDecision(ref: FeishuCardRef, clientId: string, name: string, now: number): void;

  postOf(ref: FeishuPostRef): FeishuPostRecord | null;
  postByMessageId(messageId: FeishuMessageId): FeishuPostRecord | null;
  savePost(record: Omit<FeishuPostRecord, "updatedAt" | "mediaKey"> & { mediaKey?: string | null }, now: number): void;
  pendingCards(pmId: PmId | null): Iterable<FeishuPostRecord>;
  streamingPosts(chatId: FeishuChatId, limit: number): FeishuPostRecord[];
  uploadingPosts(chatId: FeishuChatId, limit: number): FeishuPostRecord[];
  prunePosts(before: number, nowMs?: number): number;

  avatarKey(look: SlimeLook, hash: string): FeishuImageKey | null;
  saveAvatarKey(look: SlimeLook, imageKey: FeishuImageKey, hash: string, now: number): void;
}

function pruneFeishuTables(db: Db, before: number, nowMs?: number): number {
  return db.transaction(() => {
    db.run(
      `DELETE FROM feishu_decisions
        WHERE decided_at < ?
           OR rowid NOT IN (SELECT rowid FROM feishu_decisions ORDER BY decided_at DESC, rowid DESC LIMIT ?)`,
      before,
      FEISHU_DECISIONS_MAX_ROWS,
    );
    db.run(
      "UPDATE feishu_posts SET card_id = NULL WHERE ref_kind IN ('chat_policy', 'router_settings') AND card_id IS NOT NULL AND updated_at < ?",
      before,
    );
    const removedPosts = db.run(
      `DELETE FROM feishu_posts
        WHERE state IN ('final', 'card_settled')
          AND ref_kind NOT IN ('chat_policy', 'router_settings')
          AND (
            updated_at < ?
            OR rowid NOT IN (
              SELECT rowid FROM feishu_posts
               WHERE state IN ('final', 'card_settled')
                 AND ref_kind NOT IN ('chat_policy', 'router_settings')
               ORDER BY updated_at DESC, rowid DESC
               LIMIT ?
            )
          )`,
      before,
      FEISHU_POSTS_MAX_ROWS,
    ).changes;
    db.run(
      `DELETE FROM feishu_router_events
        WHERE id <= COALESCE((SELECT id FROM feishu_router_events ORDER BY id DESC LIMIT 1 OFFSET ?), 0)`,
      FEISHU_ROUTER_EVENTS_MAX_ROWS,
    );
    if (nowMs !== undefined) {
      const eventCutoff = nowMs - FEISHU_ROUTER_EVENTS_TTL_MS;
      db.run(
        `DELETE FROM feishu_router_events
          WHERE (item_id IS NOT NULL AND EXISTS (SELECT 1 FROM router_items r WHERE r.id = feishu_router_events.item_id AND r.created_at <= ?))
             OR (command_id IS NOT NULL AND EXISTS (SELECT 1 FROM router_commands c WHERE c.id = feishu_router_events.command_id AND c.updated_at <= ?))
             OR (ask_message_id IS NOT NULL AND EXISTS (SELECT 1 FROM messages m WHERE m.id = feishu_router_events.ask_message_id AND m.created_at <= ?))`,
        eventCutoff,
        eventCutoff,
        eventCutoff,
      );
    }
    return removedPosts;
  });
}

export function createFeishuStore(db: Db): FeishuStore {
  const app = (): FeishuAppRecord | null => {
    const row = db.get<AppRow>("SELECT * FROM feishu_app WHERE id = 1");
    return row === undefined ? null : toApp(row);
  };
  const chatWhere = (where: string, ...params: (string | number)[]): FeishuChatBinding | null => {
    const row = db.get<ChatRow>(`SELECT * FROM feishu_chats WHERE ${where}`, ...params);
    return row === undefined ? null : toChat(row);
  };
  const chatById = (chatId: FeishuChatId) => chatWhere("chat_id = ?", chatId);
  const mustChat = (chatId: FeishuChatId): FeishuChatBinding => {
    const chat = chatById(chatId);
    if (chat === null) throw new Error(`feishu chat ${chatId} not found`);
    return chat;
  };
  const chatOfTarget = (target: FeishuChatTarget) =>
    target.kind === "router" ? chatWhere("target = 'router'") : chatWhere("target = 'pm' AND pm_id = ?", target.pmId);
  const clear = () =>
    db.transaction(() => {
      for (const table of ["feishu_inbound_cursors", "feishu_posts", "feishu_chats", "feishu_avatars", "feishu_router_events", "feishu_decisions", "feishu_app"]) db.run(`DELETE FROM ${table}`);
    });
  const postWhere = (where: string, ...params: (string | number)[]): FeishuPostRecord | null => {
    const row = db.get<PostRow>(`SELECT * FROM feishu_posts WHERE ${where}`, ...params);
    return row === undefined ? null : toPost(row);
  };
  const postOf = (ref: FeishuPostRef) => {
    const key = refKey(ref);
    return postWhere("ref_kind = ? AND ref_id = ? AND part = ?", key.kind, key.id, key.part);
  };

  return {
    app,
    saveApp(input, now) {
      return db.transaction(() => {
        const existing = app();
        if (existing !== null && existing.appId !== input.appId) clear();
        const kept = existing !== null && existing.appId === input.appId ? existing : null;
        const owner = kept?.ownerOpenId ?? input.ownerOpenId;
        db.run(
          `INSERT INTO feishu_app (id, app_id, brand, bot_open_id, bot_name, owner_open_id, enabled, created_at, updated_at)
           VALUES (1, ?, ?, ?, ?, ?, 1, ?, ?)
           ON CONFLICT (id) DO UPDATE SET brand = excluded.brand, bot_open_id = excluded.bot_open_id, bot_name = excluded.bot_name,
             owner_open_id = excluded.owner_open_id, updated_at = excluded.updated_at`,
          input.appId,
          input.brand,
          input.botOpenId,
          input.botName,
          owner,
          kept?.createdAt ?? now,
          now,
        );
        db.run("DELETE FROM feishu_app_tombstone");
        return app()!;
      });
    },
    bindOwner(openId, now) {
      const current = app();
      if (current === null) throw new Error("feishu app not configured");
      if (current.ownerOpenId !== null) return current;
      const stamp = Math.max(now, current.updatedAt + 1);
      db.run("UPDATE feishu_app SET owner_open_id = ?, updated_at = ? WHERE id = 1", openId, stamp);
      return app()!;
    },
    setEnabled(enabled, now) {
      db.run("UPDATE feishu_app SET enabled = ?, updated_at = ? WHERE id = 1", enabled ? 1 : 0, now);
    },
    tombstone() {
      const row = db.get<TombstoneRow>("SELECT disconnected_at, dissolve_chats FROM feishu_app_tombstone WHERE id = 1");
      return row === undefined ? null : { disconnectedAt: row.disconnected_at, dissolveChats: row.dissolve_chats === 1 };
    },
    saveTombstone(disconnectedAt, dissolveChats) {
      db.run(
        `INSERT INTO feishu_app_tombstone (id, disconnected_at, dissolve_chats) VALUES (1, ?, ?)
         ON CONFLICT (id) DO UPDATE SET disconnected_at = excluded.disconnected_at, dissolve_chats = excluded.dissolve_chats`,
        disconnectedAt,
        dissolveChats ? 1 : 0,
      );
    },
    clear,

    chats: () => db.all<ChatRow>("SELECT * FROM feishu_chats ORDER BY target DESC, pm_id").map(toChat),
    chatById,
    chatOfTarget,
    upsertChat(input, now) {
      return db.transaction(() => {
        const existing = chatOfTarget(input.target);
        if (existing === null) {
          db.run(
            `INSERT INTO feishu_chats (chat_id, target, pm_id, name, label, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
            input.chatId,
            input.target.kind,
            input.target.kind === "pm" ? input.target.pmId : null,
            input.name,
            input.label,
            now,
            now,
          );
        } else {
          if (existing.chatId !== input.chatId) {
            db.run("DELETE FROM feishu_posts WHERE chat_id = ?", existing.chatId);
            db.run("DELETE FROM feishu_inbound_cursors WHERE chat_id = ?", existing.chatId);
          }
          db.run(
            `UPDATE feishu_chats SET chat_id = ?, name = ?, label = ?, archived_at = NULL,
               avatar_fruit = CASE WHEN chat_id = ? THEN avatar_fruit ELSE NULL END,
               last_message_id = CASE WHEN chat_id = ? THEN last_message_id ELSE NULL END,
               last_router_event_id = CASE WHEN chat_id = ? THEN last_router_event_id ELSE NULL END,
               updated_at = ?
             WHERE chat_id = ?`,
            input.chatId,
            input.name,
            input.label,
            input.chatId,
            input.chatId,
            input.chatId,
            now,
            existing.chatId,
          );
        }
        return mustChat(input.chatId);
      });
    },
    renameChat(chatId, name, label, now) {
      db.run("UPDATE feishu_chats SET name = ?, label = COALESCE(?, label), updated_at = ? WHERE chat_id = ?", name, label, now, chatId);
    },
    setChatAvatar(chatId, look, now) {
      db.run("UPDATE feishu_chats SET avatar_fruit = ?, updated_at = ? WHERE chat_id = ?", lookKey(look), now, chatId);
    },
    clearChatAvatars(look, now) {
      db.run("UPDATE feishu_chats SET avatar_fruit = NULL, updated_at = ? WHERE avatar_fruit = ?", now, lookKey(look));
    },
    setChatPolicy(pmId, policy, now) {
      const chat = chatOfTarget({ kind: "pm", pmId });
      if (chat === null) throw new Error(`feishu chat of pm ${pmId} not found`);
      db.run(
        "UPDATE feishu_chats SET trigger_mode = COALESCE(?, trigger_mode), guest_tier = COALESCE(?, guest_tier), updated_at = ? WHERE chat_id = ?",
        policy.triggerMode ?? null,
        policy.guestTier ?? null,
        now,
        chat.chatId,
      );
      return mustChat(chat.chatId);
    },
    setChatArchived(chatId, archivedAt, now) {
      db.transaction(() => {
        db.run("DELETE FROM feishu_posts WHERE chat_id = ?", chatId);
        db.run("DELETE FROM feishu_inbound_cursors WHERE chat_id = ?", chatId);
        db.run("UPDATE feishu_chats SET archived_at = ?, updated_at = ? WHERE chat_id = ?", archivedAt, now, chatId);
      });
    },
    removeChat(chatId) {
      db.transaction(() => {
        if (chatById(chatId)?.target.kind === "router") db.run("DELETE FROM feishu_router_events");
        db.run("DELETE FROM feishu_chats WHERE chat_id = ?", chatId);
      });
    },
    advanceWatermark(chatId, mark, now) {
      db.run(
        `UPDATE feishu_chats SET
           last_message_id = CASE WHEN ? IS NULL THEN last_message_id ELSE MAX(COALESCE(last_message_id, -1), ?) END,
           last_router_event_id = CASE WHEN ? IS NULL THEN last_router_event_id ELSE MAX(COALESCE(last_router_event_id, -1), ?) END,
           updated_at = ?
         WHERE chat_id = ?`,
        mark.messageId ?? null,
        mark.messageId ?? null,
        mark.routerEventId ?? null,
        mark.routerEventId ?? null,
        now,
        chatId,
      );
    },

    ackRouterEvent(chatId, id, now) {
      db.transaction(() => {
        if (db.run("UPDATE feishu_chats SET last_router_event_id = ?, updated_at = ? WHERE chat_id = ?", id, now, chatId).changes > 0) {
          db.run("DELETE FROM feishu_router_events WHERE id <= ?", id);
        }
      });
    },
    routerEventBacklog(after, keep) {
      const { n } = db.get<{ n: number }>("SELECT count(*) AS n FROM feishu_router_events WHERE id > ?", after)!;
      if (n <= keep) return null;
      const last = db.get<{ id: number }>("SELECT id FROM feishu_router_events WHERE id > ? ORDER BY id LIMIT 1 OFFSET ?", after, n - keep - 1)!;
      return { skipped: n - keep, lastSkippedId: last.id };
    },
    routerEventsAfter: (after, limit) =>
      db.all("SELECT id, item_id, command_id, ask_message_id FROM feishu_router_events WHERE id > ? ORDER BY id LIMIT ?", after, limit),
    legacyInboundCursors() {
      return db.all<{ chat_id: string; last_inbound_at: number; last_message_id: string | null; updated_at: number }>(
        `SELECT i.chat_id, i.last_inbound_at, i.last_message_id, i.updated_at
         FROM feishu_inbound_cursors i JOIN feishu_chats c ON c.chat_id = i.chat_id
         WHERE c.archived_at IS NULL
         ORDER BY i.last_inbound_at DESC, i.chat_id LIMIT ?`,
        FEISHU_INBOUND_CURSORS_MAX,
      ).flatMap((row) => {
        const chatId = parseFeishuChatId(row.chat_id);
        return chatId === null ? [] : [{
          chatId, lastInboundAt: row.last_inbound_at, lastMessageId: parseFeishuMessageId(row.last_message_id), updatedAt: row.updated_at,
        }];
      });
    },
    decision(ref) {
      const [kind, id] = decisionKey(ref);
      return db.get<{ clientId: string; name: string }>("SELECT client_id AS clientId, name FROM feishu_decisions WHERE ref_kind = ? AND ref_id = ?", kind, id) ?? null;
    },
    saveDecision(ref, clientId, name, now) {
      const [kind, id] = decisionKey(ref);
      db.run("INSERT INTO feishu_decisions VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING", kind, id, clientId, name, now);
    },
    postOf,
    postByMessageId: (messageId) => postWhere("message_id = ? AND ref_kind NOT IN ('file', 'router_file') ORDER BY updated_at DESC LIMIT 1", messageId),
    savePost(record, now) {
      const key = refKey(record.ref);
      db.transaction(() => {
        const existing = postOf(record.ref);
        if (existing !== null && record.sequence < existing.sequence) {
          throw new Error(`feishu post sequence went backwards: ${existing.sequence} -> ${record.sequence}`);
        }
        db.run(
          `INSERT INTO feishu_posts (ref_kind, ref_id, part, chat_id, message_id, card_id, sequence, state, media_key, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (ref_kind, ref_id, part) DO UPDATE SET chat_id = excluded.chat_id, message_id = excluded.message_id,
             card_id = excluded.card_id, sequence = excluded.sequence, state = excluded.state, media_key = excluded.media_key, updated_at = excluded.updated_at`,
          key.kind,
          key.id,
          key.part,
          record.chatId,
          record.messageId,
          record.cardId,
          record.sequence,
          record.state,
          record.mediaKey ?? null,
          now,
        );
      });
    },
    *pendingCards(pmId) {
      const chat = chatOfTarget(pmId === null ? { kind: "router" } : { kind: "pm", pmId });
      if (chat === null) return;
      let cursor = 0;
      for (;;) {
        const rows = db.all<PostRow & { cursor: number }>(`SELECT rowid AS cursor, * FROM feishu_posts
          WHERE chat_id = ? AND state = 'card_pending' AND rowid > ? ORDER BY rowid LIMIT ?`, chat.chatId, cursor, FEISHU_PAGE_SIZE);
        for (const row of rows) {
          cursor = row.cursor;
          yield toPost(row);
        }
        if (rows.length < FEISHU_PAGE_SIZE) return;
      }
    },
    streamingPosts(chatId, limit) {
      return db.all<PostRow>("SELECT * FROM feishu_posts WHERE chat_id = ? AND state = 'streaming' ORDER BY rowid LIMIT ?", chatId, limit).map(toPost);
    },
    uploadingPosts(chatId, limit) {
      return db.all<PostRow>("SELECT * FROM feishu_posts WHERE chat_id = ? AND state = 'uploading' ORDER BY rowid LIMIT ?", chatId, limit).map(toPost);
    },
    prunePosts(before, nowMs) {
      return pruneFeishuTables(db, before, nowMs);
    },

    avatarKey(look, hash) {
      const row = db.get<{ image_key: string }>("SELECT image_key FROM feishu_avatars WHERE look = ? AND content_sha256 = ?", lookKey(look), hash);
      return row === undefined ? null : (row.image_key as FeishuImageKey);
    },
    saveAvatarKey(look, imageKey, hash, now) {
      db.run(
        `INSERT INTO feishu_avatars (look, image_key, content_sha256, uploaded_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (look) DO UPDATE SET image_key = excluded.image_key, content_sha256 = excluded.content_sha256, uploaded_at = excluded.uploaded_at`,
        lookKey(look),
        imageKey,
        hash,
        now,
      );
    },
  };
}

interface TombstoneRow {
  disconnected_at: number;
  dissolve_chats: number;
}

interface AppRow {
  app_id: string;
  brand: string;
  bot_open_id: string;
  bot_name: string;
  owner_open_id: string | null;
  enabled: number;
  created_at: number;
  updated_at: number;
}

interface ChatRow {
  chat_id: string;
  target: string;
  pm_id: number | null;
  name: string;
  label: string;
  // Holds the look key since migration 0039; the column name is kept.
  avatar_fruit: string | null;
  trigger_mode: string;
  guest_tier: string;
  archived_at: number | null;
  created_at: number;
  last_message_id: number | null;
  last_router_event_id: number | null;
}

interface PostRow {
  ref_kind: string;
  ref_id: number;
  part: number;
  chat_id: string;
  message_id: string;
  card_id: string | null;
  sequence: number;
  state: string;
  media_key: string | null;
  updated_at: number;
}

function toApp(row: AppRow): FeishuAppRecord {
  return {
    appId: row.app_id as FeishuAppId,
    brand: row.brand as FeishuBrandName,
    botOpenId: row.bot_open_id as FeishuOpenId,
    botName: row.bot_name,
    ownerOpenId: row.owner_open_id as FeishuOpenId | null,
    enabled: row.enabled === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

const watermark = (value: number | null) => (value === null || value < 0 ? null : value);

function toChat(row: ChatRow): FeishuChatBinding {
  return {
    chatId: row.chat_id as FeishuChatId,
    target: row.target === "router" ? { kind: "router" } : { kind: "pm", pmId: row.pm_id },
    name: row.name,
    label: row.label,
    avatarLook: row.avatar_fruit === null ? null : parseLookKey(row.avatar_fruit),
    triggerMode: isOneOf(FEISHU_TRIGGER_MODES, row.trigger_mode) ? row.trigger_mode : "auto",
    guestTier: resolveFeishuGuestTier(row.guest_tier),
    archivedAt: row.archived_at,
    createdAt: row.created_at,
    lastMessageId: watermark(row.last_message_id),
    lastRouterEventId: watermark(row.last_router_event_id),
  };
}

function decisionKey(ref: FeishuCardRef): [string, number] {
  return ref.kind === "router_item" ? ["router_item", ref.itemId] : ["ask", ref.askMessageId];
}

function refKey(ref: FeishuPostRef): { kind: FeishuPostRef["kind"]; id: number; part: number } {
  switch (ref.kind) {
    case "message":
    case "file":
    case "router_file":
      return { kind: ref.kind, id: ref.messageId, part: ref.part };
    case "router_ask":
      return { kind: ref.kind, id: ref.messageId, part: 0 };
    case "router_item":
      return { kind: ref.kind, id: ref.itemId, part: 0 };
    case "router_command":
      return { kind: ref.kind, id: ref.commandId, part: ref.part ?? 0 };
    case "chat_policy":
      return { kind: ref.kind, id: ref.pmId, part: 0 };
    case "router_settings":
      return { kind: ref.kind, id: 1, part: 0 };
  }
}

function toRef(row: PostRow): FeishuPostRef {
  switch (row.ref_kind) {
    case "message":
    case "file":
      return { kind: row.ref_kind, messageId: row.ref_id, part: row.part };
    case "router_file":
      return { kind: "router_file", messageId: row.ref_id, part: row.part };
    case "router_ask":
      return { kind: "router_ask", messageId: row.ref_id };
    case "router_item":
      return { kind: "router_item", itemId: row.ref_id };
    case "router_command":
      return { kind: "router_command", commandId: row.ref_id, ...(row.part > 0 ? { part: row.part } : {}) };
    case "router_settings":
      return { kind: "router_settings" };
    default:
      return { kind: "chat_policy", pmId: row.ref_id };
  }
}

function toPost(row: PostRow): FeishuPostRecord {
  return {
    ref: toRef(row),
    chatId: row.chat_id as FeishuChatId,
    messageId: row.message_id as FeishuMessageId,
    cardId: row.card_id as FeishuCardId | null,
    sequence: row.sequence,
    state: row.state as FeishuPostState,
    mediaKey: row.media_key,
    updatedAt: row.updated_at,
  };
}
