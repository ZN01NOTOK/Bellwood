import { randomInt } from "node:crypto";
import {
  parseFeishuOpenId,
  type FeishuBindCodeResponse,
  type FeishuChatPolicyRequest,
  type FeishuChatTarget,
  type FeishuChatView,
  type FeishuConnectionState,
  type FeishuStatusView,
} from "../../shared/feishu.ts";
import { FEISHU_BIND_CODE_TTL_MS } from "../../shared/limits.ts";
import type { FeishuPeerAppSync } from "./account-bot.ts";
import { handleError } from "./api.ts";
import { adoptRouterChat, deleteChat, ensureRouterChat, syncChats } from "./chat-sync.ts";
import { broadcastPeerApp, broadcastPeerAppNow, checkScopes, connectWith, forgetPreviousApp, reconcilePeerApp, syncTransport } from "./connection.ts";
import { clearLinkError, displayOwner, errorText, isCenter, isReady, owner, recordLinkError, serializeAppMutation, type FeishuContext } from "./context.ts";
import { requestControl, retrySyncLater, settleIdle } from "./lanes.ts";
import { refreshPolicyCard } from "./settings-cards.ts";
import { FEISHU_APP_ADDONS, feishuAppPreset } from "./scopes.ts";
import { removeFeishuSecrets, writeFeishuSecrets, type FeishuSecrets } from "./secrets.ts";
import type { registerFeishuApp } from "./sdk.ts";
import { FeishuSetupError, type FeishuSetupService } from "./setup.ts";
import type { FeishuAppRecord, FeishuAppTombstone, FeishuChatBinding } from "./store.ts";
import { FeishuRegistrationError } from "./transport.ts";

type ConfiguredSync = Extract<FeishuPeerAppSync, { kind: "configured" }>;

function connectionState(ctx: FeishuContext): FeishuConnectionState {
  if (ctx.life.closed) return "unconfigured";
  if (ctx.app.registration !== null) return "registering";
  const app = ctx.store.app();
  if (ctx.link.secrets === null || app === null) return "unconfigured";
  if (!app.enabled) return "disabled";
  if (ctx.link.authFailed) return "auth_failed";
  if (!isReady(ctx)) return "connecting";
  if (app.ownerOpenId === null) return "awaiting_owner";
  if (ctx.link.missing.length > 0) return "needs_permission";
  return "connected";
}

function chatView(ctx: FeishuContext, chat: FeishuChatBinding): FeishuChatView | null {
  if (chat.target.kind === "pm" && chat.target.pmId === null) return null;
  const o = owner(ctx);
  const guests = (ctx.directory.peekMembers(chat.chatId) ?? []).filter((m) => m.openId !== o).length;
  return {
    chatId: chat.chatId,
    target: chat.target as FeishuChatTarget,
    name: chat.name,
    mode: guests > 0 ? "shared" : "solo",
    triggerMode: chat.triggerMode,
    guestTier: chat.guestTier,
    guestCount: guests,
    archived: chat.archivedAt !== null,
  };
}

function closedStatus(ctx: FeishuContext): FeishuStatusView {
  return {
    state: "unconfigured",
    brand: ctx.link.secrets?.brand ?? null,
    appId: null,
    botName: null,
    ownerOpenId: null,
    ownerName: null,
    registration: null,
    missing: [],
    lastError: ctx.link.lastError,
    ...(ctx.options.lease !== undefined ? { hosting: false } : {}),
    chats: [],
  };
}

function status(ctx: FeishuContext): FeishuStatusView {
  if (ctx.life.closed) return closedStatus(ctx);
  const app = ctx.store.app();
  const registration = ctx.app.registration;
  return {
    state: connectionState(ctx),
    brand: app?.brand ?? ctx.link.secrets?.brand ?? null,
    appId: app?.appId ?? null,
    botName: app?.botName ?? null,
    ownerOpenId: app?.ownerOpenId ?? null,
    ownerName: app?.ownerOpenId ? displayOwner(ctx) : null,
    registration: registration === null ? null : { url: registration.url, expiresAt: registration.expiresAt },
    missing: [...ctx.link.missing],
    lastError: ctx.link.lastError,
    ...(ctx.options.lease !== undefined ? { hosting: isCenter(ctx) } : {}),
    chats: ctx.store.chats().flatMap((c) => (c.target.kind === "router" && !isCenter(ctx) ? [] : (chatView(ctx, c) ?? []))),
  };
}

function abortRegistration(ctx: FeishuContext) {
  ctx.app.registration?.abort.abort();
  ctx.app.registration = null;
}

async function finishRegistration(ctx: FeishuContext, abort: AbortController, result: Awaited<ReturnType<typeof registerFeishuApp>>) {
  if (abort.signal.aborted || ctx.life.closed) return;
  ctx.life.connectingCount++;
  ctx.app.registration = null;
  try {
    await connectWith(ctx, { brand: result.brand, appId: result.appId, appSecret: result.appSecret }, parseFeishuOpenId(result.scannerOpenId));
  } catch (error) {
    handleError(ctx, error);
  } finally {
    ctx.life.connectingCount--;
    settleIdle(ctx);
  }
}

function failRegistration(ctx: FeishuContext, abort: AbortController, error: unknown) {
  if (abort.signal.aborted || ctx.life.closed) return;
  ctx.app.registration = null;
  const code = error instanceof FeishuRegistrationError ? error.code : "error";
  ctx.log(`飞书：扫码建应用没成：${errorText(error)}`);
  recordLinkError(
    ctx,
    code === "access_denied" ? "扫码后点了拒绝" : code === "expired_token" ? "二维码过期了，重新扫一次" : "扫码建应用没成，重新扫一次；还不行看日志",
  );
}

async function startRegistration(ctx: FeishuContext): Promise<FeishuStatusView> {
  if (ctx.life.closed) return status(ctx);
  abortRegistration(ctx);
  const abort = new AbortController();
  let resolveUrl!: () => void;
  const urlReady = new Promise<void>((resolve) => (resolveUrl = resolve));
  const register = await ctx.registerFn();
  if (ctx.life.closed) return status(ctx);
  const done = register({
    preset: feishuAppPreset(ctx.options.device.name),
    addons: FEISHU_APP_ADDONS,
    signal: abort.signal,
    handlers: {
      onUrl: (info) => {
        if (abort.signal.aborted) return;
        ctx.app.registration = { url: info.url, expiresAt: info.expiresAt, abort };
        resolveUrl();
      },
    },
  });
  void done.then(
    (result) => finishRegistration(ctx, abort, result),
    (error: unknown) => failRegistration(ctx, abort, error),
  );
  await Promise.race([urlReady, done.then(() => undefined, () => undefined)]);
  return status(ctx);
}

function issueBindCode(ctx: FeishuContext): FeishuBindCodeResponse {
  if (ctx.life.closed) throw new FeishuSetupError("飞书服务已关闭");
  const app = ctx.store.app();
  if (app === null) throw new FeishuSetupError("还没接飞书应用");
  if (app.ownerOpenId !== null) throw new FeishuSetupError("已经认过主人了；要换主人先断开");
  if (!isCenter(ctx)) throw new FeishuSetupError("只有当前飞书中心电脑能生成认主码");
  const bindCode = { code: String(randomInt(0, 1_000_000)).padStart(6, "0"), expiresAt: ctx.now() + FEISHU_BIND_CODE_TTL_MS };
  ctx.app.bindCode = bindCode;
  return { ...bindCode };
}

function consumeBindCode(ctx: FeishuContext, text: string, at: number): boolean {
  const bindCode = ctx.app.bindCode;
  if (bindCode === null || bindCode.expiresAt <= at || text.trim() !== bindCode.code) return false;
  ctx.app.bindCode = null;
  return true;
}

export async function setChatPolicy(ctx: FeishuContext, input: FeishuChatPolicyRequest): Promise<FeishuChatView> {
  if (ctx.life.closed) throw new FeishuSetupError("飞书服务已关闭");
  let chat: FeishuChatBinding;
  try {
    const policy = { ...(input.triggerMode ? { triggerMode: input.triggerMode } : {}), ...(input.guestTier ? { guestTier: input.guestTier } : {}) };
    chat = ctx.store.setChatPolicy(input.pmId, policy, ctx.now());
  } catch {
    throw new FeishuSetupError("这个项目经理还没有飞书群");
  }
  await refreshPolicyCard(ctx, input.pmId);
  return chatView(ctx, chat)!;
}

async function resync(ctx: FeishuContext): Promise<FeishuStatusView> {
  if (ctx.life.closed) return status(ctx);
  if (ctx.app.registration === null && (ctx.link.secrets === null || ctx.store.app() === null)) {
    await reconcilePeerApp(ctx);
    if (ctx.life.closed || ctx.link.transport === null || !isReady(ctx)) return status(ctx);
  }
  if (ctx.life.closed) return status(ctx);
  if (ctx.link.transport === null || !isReady(ctx)) throw new FeishuSetupError("飞书没连上");
  const errorSeqBefore = ctx.link.lastErrorSeq;
  ctx.directory.markAllStale();
  await checkScopes(ctx);
  if (ctx.life.closed) return status(ctx);
  await ensureRouterChat(ctx);
  if (ctx.life.closed) return status(ctx);
  const settled = await syncChats(ctx);
  if (ctx.life.closed) return status(ctx);
  if (!settled) retrySyncLater(ctx);
  else clearLinkError(ctx, errorSeqBefore);
  await reconcilePeerApp(ctx);
  return status(ctx);
}

async function disconnectLocal(ctx: FeishuContext, dissolveChats: boolean, tombstone: FeishuAppTombstone) {
  if (ctx.life.closed) return;
  abortRegistration(ctx);
  if (dissolveChats && ctx.link.transport !== null) {
    for (const chat of ctx.store.chats()) {
      if (ctx.life.closed) return;
      if (chat.target.kind === "pm" && chat.archivedAt === null) {
        await deleteChat(ctx, chat.chatId).catch((error: unknown) => ctx.log(`飞书：解散群出错：${errorText(error)}`));
      }
    }
  }
  if (ctx.life.closed) return;
  ctx.link.secrets = null;
  ctx.app.bindCode = null;
  ctx.link.authFailed = false;
  clearLinkError(ctx);
  ctx.link.missing = [];
  ctx.link.mentionOnly = false;
  ctx.app.ownerName = null;
  ctx.app.syncedRouterChatId = null;
  ctx.catchUp.hadLiveSession = false;
  ctx.inboundSync.resetForApp(null);
  ctx.catchUp.cursorHold.clear();
  ctx.options.lease?.refresh();
  await syncTransport(ctx);
  await removeFeishuSecrets(ctx.options.secretsFile);
  if (ctx.life.closed) return;
  ctx.db.transaction(() => {
    ctx.store.clear();
    ctx.store.saveTombstone(tombstone.disconnectedAt, tombstone.dissolveChats);
  });
  ctx.directory.clear();
  ctx.contexts.clearAll();
  ctx.catalogRefresh.pms.clear();
  ctx.catalogRefresh.router = false;
}

async function disconnect(ctx: FeishuContext, dissolveChats: boolean): Promise<FeishuStatusView> {
  const completed = await serializeAppMutation(ctx, async () => {
    if (ctx.life.closed) return false;
    ctx.app.disconnectSeq++;
    const prevUpdatedAt = ctx.store.app()?.updatedAt ?? 0;
    const at = Math.max(ctx.now(), prevUpdatedAt > 0 ? prevUpdatedAt + 1 : 0, ctx.app.lastDisconnectedAt ?? 0);
    ctx.app.lastDisconnectedAt = at;
    ctx.app.lastDissolveChats = dissolveChats;
    await disconnectLocal(ctx, dissolveChats, { disconnectedAt: at, dissolveChats });
    return !ctx.life.closed;
  });
  if (!completed || ctx.life.closed) return status(ctx);
  await broadcastPeerAppNow(ctx);
  return status(ctx);
}

export function createSetupService(ctx: FeishuContext): FeishuSetupService {
  return {
    status: () => status(ctx),
    startRegistration: () => startRegistration(ctx),
    cancelRegistration() {
      abortRegistration(ctx);
      return status(ctx);
    },
    async saveCredentials(input) {
      await connectWith(ctx, { brand: input.brand, appId: input.appId.trim(), appSecret: input.appSecret.trim() }, null);
      return status(ctx);
    },
    issueBindCode: () => issueBindCode(ctx),
    consumeBindCode: (text, at) => consumeBindCode(ctx, text, at),
    setChatPolicy: (input) => setChatPolicy(ctx, input),
    resync: () => resync(ctx),
    disconnect: (input) => disconnect(ctx, input.dissolveChats),
  };
}

function adoptSyncedRouterChat(ctx: FeishuContext, sync: ConfiguredSync) {
  if (ctx.life.closed || sync.routerChatId === null || ctx.store.chatOfTarget({ kind: "router" }) !== null) return;
  ctx.app.syncedRouterChatId = sync.routerChatId;
  adoptRouterChat(ctx, sync.routerChatId);
}

function sameApp(ctx: FeishuContext, cur: FeishuAppRecord | null, sync: ConfiguredSync): boolean {
  const secrets = ctx.link.secrets;
  return (
    cur !== null &&
    secrets !== null &&
    cur.enabled &&
    cur.appId === sync.appId &&
    cur.brand === sync.brand &&
    secrets.appSecret === sync.appSecret &&
    cur.botOpenId === sync.botOpenId &&
    cur.botName === sync.botName &&
    cur.ownerOpenId === sync.ownerOpenId
  );
}

async function applyPeerDisconnectLocal(ctx: FeishuContext, sync: Extract<FeishuPeerAppSync, { kind: "disconnected" }>): Promise<boolean> {
  if (ctx.life.closed) return false;
  const cur = ctx.store.app();
  if (cur !== null && sync.updatedAt < cur.updatedAt) return false;
  const prevAt = ctx.app.lastDisconnectedAt;
  if (
    cur === null &&
    ctx.link.secrets === null &&
    prevAt !== null &&
    (sync.updatedAt < prevAt || (sync.updatedAt === prevAt && sync.dissolveChats === ctx.app.lastDissolveChats))
  ) {
    return false;
  }
  ctx.app.disconnectSeq++;
  const nextAt = Math.max(prevAt ?? 0, sync.updatedAt);
  const nextDissolve = prevAt !== null && sync.updatedAt < prevAt ? ctx.app.lastDissolveChats : sync.dissolveChats;
  ctx.app.lastDisconnectedAt = nextAt;
  ctx.app.lastDissolveChats = nextDissolve;
  if (cur === null && ctx.link.secrets === null) {
    ctx.store.saveTombstone(nextAt, nextDissolve);
    return false;
  }
  await disconnectLocal(ctx, sync.dissolveChats, { disconnectedAt: nextAt, dissolveChats: nextDissolve });
  return !ctx.life.closed;
}

async function applyPeerConfiguredLocal(ctx: FeishuContext, sync: ConfiguredSync): Promise<boolean> {
  if (ctx.life.closed) return false;
  if (ctx.app.lastDisconnectedAt !== null && sync.updatedAt <= ctx.app.lastDisconnectedAt) return false;
  const cur = ctx.store.app();
  if (sameApp(ctx, cur, sync)) {
    if (cur !== null && sync.updatedAt > cur.updatedAt) {
      ctx.store.saveApp({ appId: sync.appId, brand: sync.brand, botOpenId: sync.botOpenId, botName: sync.botName, ownerOpenId: sync.ownerOpenId }, sync.updatedAt);
    }
    adoptSyncedRouterChat(ctx, sync);
    return false;
  }
  if (cur !== null && cur.enabled && sync.updatedAt < cur.updatedAt) {
    if (cur.appId !== sync.appId) return false;
    const ownerAdded = cur.ownerOpenId === null && sync.ownerOpenId !== null;
    if (ownerAdded) ctx.store.bindOwner(sync.ownerOpenId!, cur.updatedAt);
    adoptSyncedRouterChat(ctx, sync);
    if (ownerAdded) {
      requestControl(ctx, "sync");
      return true;
    }
    return false;
  }
  const nextSecrets: FeishuSecrets = { brand: sync.brand, appId: sync.appId, appSecret: sync.appSecret };
  await writeFeishuSecrets(ctx.options.secretsFile, nextSecrets);
  if (ctx.life.closed) return false;
  ctx.app.lastDisconnectedAt = null;
  ctx.app.lastDissolveChats = false;
  ctx.link.secrets = nextSecrets;
  if (cur !== null && cur.appId !== sync.appId) forgetPreviousApp(ctx);
  const ownerAdded = cur !== null && cur.appId === sync.appId && cur.ownerOpenId === null && sync.ownerOpenId !== null;
  ctx.store.saveApp({ appId: sync.appId, brand: sync.brand, botOpenId: sync.botOpenId, botName: sync.botName, ownerOpenId: sync.ownerOpenId }, sync.updatedAt);
  ctx.store.setEnabled(true, sync.updatedAt);
  ctx.inboundSync.resetForApp(sync.appId);
  adoptSyncedRouterChat(ctx, sync);
  ctx.link.authFailed = false;
  clearLinkError(ctx);
  ctx.options.lease?.refresh();
  await syncTransport(ctx);
  if (ctx.life.closed) return false;
  if (ownerAdded) requestControl(ctx, "sync");
  return true;
}

export async function applyPeerApp(ctx: FeishuContext, sync: FeishuPeerAppSync) {
  if (ctx.life.closed) return;
  const shouldBroadcast = await serializeAppMutation(ctx, () =>
    sync.kind === "disconnected" ? applyPeerDisconnectLocal(ctx, sync) : applyPeerConfiguredLocal(ctx, sync),
  );
  if (shouldBroadcast && !ctx.life.closed) broadcastPeerApp(ctx);
}
