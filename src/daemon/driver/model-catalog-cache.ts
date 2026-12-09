import { chmodSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname } from "node:path";
import {
  AGENT_VENDORS,
  MAX_CATALOG_DESCRIPTION_CHARS,
  MAX_CATALOG_LABEL_CHARS,
  MAX_CATALOG_MODELS,
  MODEL_CATALOG_CACHE_MAX_AGE_MS,
  MODEL_CATALOG_CACHE_MAX_BYTES,
  checkModel,
  completeModelCatalog,
  truncateChars,
  type AgentVendor,
  type CatalogModel,
  type ModelCatalog,
} from "../../shared/index.ts";
import { writeFileAtomicSyncWithRetry } from "../platform/index.ts";

export const MODEL_CATALOG_CACHE_SCHEMA_VERSION = 1 as const;

export interface PersistedVendorCatalogEntry {
  readonly probedAt: number;
  readonly inputs: string;
  readonly probeState: string;
  readonly catalog: ModelCatalog;
}

export interface PersistedModelCatalogCache {
  readonly version: typeof MODEL_CATALOG_CACHE_SCHEMA_VERSION;
  readonly vendors: Partial<Record<AgentVendor, PersistedVendorCatalogEntry>>;
}

export interface LoadedModelCatalogCache {
  readonly entries: Partial<Record<AgentVendor, PersistedVendorCatalogEntry>>;
  readonly dirty: boolean;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sanitizeStringArray(raw: unknown): string[] | null {
  if (!Array.isArray(raw)) return null;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") return null;
    const trimmed = item.trim();
    if (trimmed === "" || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function sanitizeCatalogModel(vendor: AgentVendor, raw: unknown): CatalogModel | null {
  if (!isPlainObject(raw)) return null;
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  if (id === "" || checkModel(vendor, id) !== null) return null;
  const labelRaw = typeof raw.label === "string" && raw.label.trim() !== "" ? raw.label.trim() : id;
  const label = truncateChars(labelRaw, MAX_CATALOG_LABEL_CHARS);
  const descRaw = typeof raw.description === "string" && raw.description.trim() !== "" ? raw.description.trim() : null;
  const description = descRaw === null ? null : truncateChars(descRaw, MAX_CATALOG_DESCRIPTION_CHARS);
  let efforts: readonly string[] | null = null;
  if (raw.efforts !== null && raw.efforts !== undefined) {
    const parsedEfforts = sanitizeStringArray(raw.efforts);
    if (parsedEfforts === null) return null;
    efforts = parsedEfforts;
  }
  return { id, label, description, efforts };
}

function sanitizeEffortLabels(raw: unknown): Record<string, string> | undefined {
  if (!isPlainObject(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value !== "string" || value.trim() === "") continue;
    out[key] = truncateChars(value.trim(), MAX_CATALOG_LABEL_CHARS);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function sanitizePersistedCatalog(vendor: AgentVendor, raw: unknown): ModelCatalog | null {
  if (!isPlainObject(raw)) return null;
  if (raw.vendor !== vendor || raw.source !== "vendor" || !Array.isArray(raw.models)) return null;
  const models: CatalogModel[] = [];
  const seen = new Set<string>();
  for (const item of raw.models) {
    if (models.length >= MAX_CATALOG_MODELS) break;
    const model = sanitizeCatalogModel(vendor, item);
    if (model === null || seen.has(model.id)) continue;
    seen.add(model.id);
    models.push(model);
  }
  if (models.length === 0) return null;
  const defaultEfforts = raw.defaultEfforts === null || raw.defaultEfforts === undefined ? null : sanitizeStringArray(raw.defaultEfforts);
  const defaultEffort = typeof raw.defaultEffort === "string" && raw.defaultEffort.trim() !== "" ? raw.defaultEffort.trim() : null;
  const defaultModel = typeof raw.defaultModel === "string" && raw.defaultModel.trim() !== ""
    ? truncateChars(raw.defaultModel.trim(), MAX_CATALOG_LABEL_CHARS)
    : null;
  const defaultModelId = typeof raw.defaultModelId === "string" && raw.defaultModelId.trim() !== "" && checkModel(vendor, raw.defaultModelId.trim()) === null
    ? raw.defaultModelId.trim()
    : null;
  const efforts = sanitizeStringArray(raw.efforts);
  const effortLabels = sanitizeEffortLabels(raw.effortLabels);
  const completed = completeModelCatalog({
    vendor,
    label: typeof raw.label === "string" && raw.label.trim() !== "" ? truncateChars(raw.label.trim(), MAX_CATALOG_LABEL_CHARS) : vendor,
    source: "vendor",
    availability: "available",
    models,
    defaultEfforts,
    ...(defaultEffort !== null ? { defaultEffort } : {}),
    defaultModel,
    defaultModelId,
    efforts: efforts ?? [],
    ...(effortLabels !== undefined ? { effortLabels } : {}),
    customModelExample: typeof raw.customModelExample === "string" ? raw.customModelExample : null,
  });
  const { probing: _omit, ...clean } = completed;
  return { ...clean, availability: "available" };
}

export function normalizePersistedCatalog(catalog: ModelCatalog): ModelCatalog | null {
  return sanitizePersistedCatalog(catalog.vendor, catalog);
}

export function loadPersistedModelCatalogs(
  filePath: string,
  now: number,
  log?: (line: string) => void,
): LoadedModelCatalogCache {
  let rawText: string;
  try {
    const stat = statSync(filePath);
    if (!stat.isFile()) return { entries: {}, dirty: false };
    if (stat.size > MODEL_CATALOG_CACHE_MAX_BYTES) {
      log?.(`[model-catalog] Ignoring oversized model catalog cache (${stat.size} bytes)`);
      return { entries: {}, dirty: true };
    }
    rawText = readFileSync(filePath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return { entries: {}, dirty: false };
    log?.(`[model-catalog] Failed to read model catalog cache: ${err instanceof Error ? err.message : String(err)}`);
    return { entries: {}, dirty: false };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { entries: {}, dirty: true };
  }
  if (!isPlainObject(parsed) || parsed.version !== MODEL_CATALOG_CACHE_SCHEMA_VERSION || !isPlainObject(parsed.vendors)) {
    return { entries: {}, dirty: true };
  }

  const rawVendors = parsed.vendors;
  const entries: Partial<Record<AgentVendor, PersistedVendorCatalogEntry>> = {};
  const validKeys = new Set<string>(AGENT_VENDORS);
  let dirty = Object.keys(rawVendors).some((key) => !validKeys.has(key));

  for (const vendor of AGENT_VENDORS) {
    const item = rawVendors[vendor];
    if (item === undefined) continue;
    if (!isPlainObject(item)) {
      dirty = true;
      continue;
    }
    const probedAt = item.probedAt;
    const inputs = item.inputs;
    const probeState = typeof item.probeState === "string" ? item.probeState : "";
    if (
      typeof probedAt !== "number" ||
      !Number.isFinite(probedAt) ||
      probedAt < 0 ||
      now - probedAt > MODEL_CATALOG_CACHE_MAX_AGE_MS ||
      typeof inputs !== "string"
    ) {
      dirty = true;
      continue;
    }
    const catalog = sanitizePersistedCatalog(vendor, item.catalog);
    if (catalog === null) {
      dirty = true;
      continue;
    }
    entries[vendor] = { probedAt: Math.trunc(probedAt), inputs, probeState, catalog };
  }

  return { entries, dirty };
}

function serializeBoundedCache(
  entries: Partial<Record<AgentVendor, PersistedVendorCatalogEntry>>,
): string {
  const vendors: Partial<Record<AgentVendor, PersistedVendorCatalogEntry>> = {};
  for (const vendor of AGENT_VENDORS) {
    const entry = entries[vendor];
    if (!entry) continue;
    const catalog = normalizePersistedCatalog(entry.catalog);
    if (catalog === null) continue;
    vendors[vendor] = {
      probedAt: Math.trunc(entry.probedAt),
      inputs: entry.inputs,
      probeState: entry.probeState,
      catalog,
    };
  }

  const encode = () =>
    `${JSON.stringify({ version: MODEL_CATALOG_CACHE_SCHEMA_VERSION, vendors } satisfies PersistedModelCatalogCache)}\n`;
  let payload = encode();
  // Evict oldest vendor entries first if a future catalog exceeds the file byte cap.
  while (Buffer.byteLength(payload, "utf8") > MODEL_CATALOG_CACHE_MAX_BYTES) {
    const oldest = (Object.entries(vendors) as Array<[AgentVendor, PersistedVendorCatalogEntry]>)
      .sort((a, b) => a[1].probedAt - b[1].probedAt)[0];
    if (!oldest) break;
    delete vendors[oldest[0]];
    payload = encode();
  }
  return payload;
}

export function savePersistedModelCatalogs(
  filePath: string,
  entries: Partial<Record<AgentVendor, PersistedVendorCatalogEntry>>,
  log?: (line: string) => void,
): void {
  try {
    const payload = serializeBoundedCache(entries);
    if (Buffer.byteLength(payload, "utf8") > MODEL_CATALOG_CACHE_MAX_BYTES) return;
    mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
    writeFileAtomicSyncWithRetry(filePath, payload, { mode: 0o600, fsync: true });
    if (process.platform !== "win32" && existsSync(filePath)) {
      try {
        chmodSync(filePath, 0o600);
      } catch {
      }
    }
  } catch (err) {
    log?.(`[model-catalog] Failed to persist model catalog cache: ${err instanceof Error ? err.message : String(err)}`);
  }
}
