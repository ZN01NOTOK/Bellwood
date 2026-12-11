import type { DeviceId } from "../../shared/api.ts";
import {
  compareCausalStamp,
  defaultRouterSettings,
  type RouterCausalStamp,
  type RouterConfigSyncPayload,
  type RouterSettings,
  type RouterSyncDomain,
} from "../../shared/router.ts";
import { isAgentVendor } from "../../shared/vendors.ts";
import type { Db } from "../store/index.ts";
import { ROUTER_SYNC_REV_MAX } from "../../shared/limits.ts";
import { fail, type LedgerContext } from "./context.ts";
import { persistRouterCapabilityPolicyIn, readRouterCapabilityPolicy } from "./pm-capabilities.ts";

interface RouterSyncMetaDbRow {
  rev: number;
  writer: string;
}

interface RouterSettingsDbRow {
  vendor: string | null;
  model: string | null;
  effort: string | null;
  updated_at: number;
}

function hasExistingCustomData(db: Db, domain: RouterSyncDomain): boolean {
  if (domain === "settings") {
    const row = db.get<{ vendor: string | null; model: string | null; effort: string | null }>(
      "SELECT vendor, model, effort FROM router_settings WHERE id = 1",
    );
    return row !== undefined && (row.vendor !== null || row.model !== null || row.effort !== null);
  }
  return (
    db.get("SELECT 1 AS x FROM router_capability_policies LIMIT 1") !== undefined ||
    db.get("SELECT 1 AS x FROM router_capability_overrides LIMIT 1") !== undefined
  );
}

/** One-time backfill for upgraded databases: empty/default machines start at rev 0 so they never outrank configured peers. */
export function ensureRouterSyncMetaIn(db: Db, domain: RouterSyncDomain, selfDeviceId: DeviceId): RouterCausalStamp {
  const existing = db.get<RouterSyncMetaDbRow>("SELECT rev, writer FROM router_sync_meta WHERE domain = ?", domain);
  if (existing !== undefined) return { rev: existing.rev, writer: existing.writer };
  const initial: RouterCausalStamp = hasExistingCustomData(db, domain)
    ? { rev: 1, writer: selfDeviceId }
    : { rev: 0, writer: "" };
  db.run(
    "INSERT OR IGNORE INTO router_sync_meta (domain, rev, writer) VALUES (?, ?, ?)",
    domain,
    initial.rev,
    initial.writer,
  );
  const row = db.get<RouterSyncMetaDbRow>("SELECT rev, writer FROM router_sync_meta WHERE domain = ?", domain);
  return row === undefined ? initial : { rev: row.rev, writer: row.writer };
}

export function bumpRouterSyncMetaIn(db: Db, domain: RouterSyncDomain, selfDeviceId: DeviceId): RouterCausalStamp {
  const current = ensureRouterSyncMetaIn(db, domain, selfDeviceId);
  if (current.rev >= ROUTER_SYNC_REV_MAX) throw fail("invalid", "Router 配置同步版本号已达上限，无法再修改");
  const next: RouterCausalStamp = { rev: current.rev + 1, writer: selfDeviceId };
  writeRouterSyncMetaIn(db, domain, next);
  return next;
}

export function writeRouterSyncMetaIn(db: Db, domain: RouterSyncDomain, stamp: RouterCausalStamp): void {
  db.run(
    `INSERT INTO router_sync_meta (domain, rev, writer)
     VALUES (?, ?, ?)
     ON CONFLICT(domain) DO UPDATE SET rev = excluded.rev, writer = excluded.writer`,
    domain,
    stamp.rev,
    stamp.writer,
  );
}

export function readRouterSettingsWithStamp(db: Db, selfDeviceId: DeviceId): RouterSettings {
  const stamp = ensureRouterSyncMetaIn(db, "settings", selfDeviceId);
  const row = db.get<RouterSettingsDbRow>("SELECT vendor, model, effort, updated_at FROM router_settings WHERE id = 1");
  if (row === undefined) return { ...defaultRouterSettings(), rev: stamp.rev, writer: stamp.writer };
  return {
    vendor: row.vendor !== null && isAgentVendor(row.vendor) ? row.vendor : null,
    model: row.model,
    effort: row.effort,
    updatedAt: row.updated_at,
    rev: stamp.rev,
    writer: stamp.writer,
  };
}

export function exportRouterConfigSnapshot(db: Db, selfDeviceId: DeviceId): RouterConfigSyncPayload {
  const settings = readRouterSettingsWithStamp(db, selfDeviceId);
  const capsStamp = ensureRouterSyncMetaIn(db, "capabilities", selfDeviceId);
  return {
    settings: {
      rev: settings.rev ?? 0,
      writer: settings.writer ?? "",
      vendor: settings.vendor,
      model: settings.model,
      effort: settings.effort,
    },
    capabilities: {
      rev: capsStamp.rev,
      writer: capsStamp.writer,
      policy: readRouterCapabilityPolicy(db),
    },
  };
}

export function applyRemoteRouterConfigSnapshot(
  ctx: LedgerContext,
  remote: RouterConfigSyncPayload,
  appendAuditIn: (actor: "system", action: string, detail: Record<string, unknown>) => void,
): { config: RouterConfigSyncPayload; changed: { settings: boolean; capabilities: boolean } } {
  const { db, now, write, deviceId } = ctx;
  return write((p) => {
    const changed = { settings: false, capabilities: false };
    const localSettingsStamp = ensureRouterSyncMetaIn(db, "settings", deviceId);
    if (compareCausalStamp(remote.settings, localSettingsStamp) > 0) {
      const vendor = remote.settings.vendor !== null && isAgentVendor(remote.settings.vendor) ? remote.settings.vendor : null;
      const model = vendor === null ? null : remote.settings.model;
      const effort = vendor === null ? null : remote.settings.effort;
      const t = now();
      db.run(
        `INSERT INTO router_settings (id, vendor, model, effort, updated_at)
         VALUES (1, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           vendor = excluded.vendor,
           model = excluded.model,
           effort = excluded.effort,
           updated_at = excluded.updated_at`,
        vendor,
        model,
        effort,
        t,
      );
      writeRouterSyncMetaIn(db, "settings", { rev: remote.settings.rev, writer: remote.settings.writer });
      const settings: RouterSettings = {
        vendor,
        model,
        effort,
        updatedAt: t,
        rev: remote.settings.rev,
        writer: remote.settings.writer,
      };
      p.changes.push({ type: "router.settings.updated", data: { settings } });
      appendAuditIn("system", "router.settings.sync", { vendor, model, effort, rev: remote.settings.rev, writer: remote.settings.writer });
      changed.settings = true;
    }

    const localCapsStamp = ensureRouterSyncMetaIn(db, "capabilities", deviceId);
    if (compareCausalStamp(remote.capabilities, localCapsStamp) > 0) {
      const t = now();
      persistRouterCapabilityPolicyIn(db, remote.capabilities.policy, t);
      writeRouterSyncMetaIn(db, "capabilities", { rev: remote.capabilities.rev, writer: remote.capabilities.writer });
      p.changes.push({
        type: "router.capabilities.updated",
        data: { rev: remote.capabilities.rev, writer: remote.capabilities.writer, updatedAt: t },
      });
      appendAuditIn("system", "router.capabilities.sync", { rev: remote.capabilities.rev, writer: remote.capabilities.writer });
      changed.capabilities = true;
    }

    return { config: exportRouterConfigSnapshot(db, deviceId), changed };
  });
}
