import type { ChildProcess } from "node:child_process";
import {
  MAX_CATALOG_LABEL_CHARS,
  MAX_CATALOG_MODELS,
  MODEL_CATALOG_TIMEOUT_MS,
  bundledModelCatalog,
  checkModel,
  truncateChars,
  vendorFailureOf,
  type CatalogModel,
  type ModelCatalog,
  type VendorAvailability,
} from "../../shared/index.ts";
import {
  STDERR_TAIL_CHARS,
  defaultAvailabilityOfError,
  parseJsonOutput,
  type VendorCatalogSource,
} from "../../daemon/driver/model-catalog.ts";
import { killChildAndWait, streamClosed, termGroupAfterExit } from "../../daemon/driver/process.ts";
import { buildChildEnv } from "../../daemon/driver/protocol.ts";
import { spawnOwnedProcess } from "../../daemon/platform/index.ts";
import { trackChild } from "../../daemon/process-ledger.ts";
import type { VendorCatalogProbe, VendorCatalogSourceOptions } from "../../daemon/vendors/types.ts";
import { CURSOR_PROBE_MAX_STDOUT_BYTES } from "./limits.ts";
import { cursorModelFamily } from "./spec.ts";

export { cursorModelFamily };

// cursor-agent models pads some lines with \u200b.
const ANSI_ESCAPE_RE = /\x1B\[[0-?]*[ -/]*[@-~]/gu;
const ZERO_WIDTH_RE = /[\u200B-\u200D\uFEFF]/gu;
const TRAILING_MARKER_RE = /\s*\((?:current|default)(?:,\s*(?:current|default))*\)\s*$/iu;
const LABEL_VARIANT_RE = /\s+(?:fast|thinking|extra high|xhigh|high|medium|low|max|minimal|none)$/iu;

export const CURSOR_AUTO_MODEL = "auto";

export interface CursorCatalogRaw {
  modelsText: string | null;
  statusJson: unknown;
  modelsError?: string | null;
  statusError?: string | null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function cleanLine(raw: string): string {
  return raw.replace(ANSI_ESCAPE_RE, "").replace(ZERO_WIDTH_RE, "").trim();
}

function stripTrailing(text: string, re: RegExp): string {
  let out = text;
  for (let next = out.replace(re, ""); next !== out && next !== ""; next = out.replace(re, "")) out = next;
  return out;
}

// The CLI lists about 275 tier and Fast IDs, but ACP accepts one preset per family.
export function parseCursorModelsText(text: string): ModelCatalog | null {
  const families = new Map<string, CatalogModel>();
  for (const rawLine of text.split(/\r?\n/u)) {
    const line = cleanLine(rawLine);
    const sep = line.indexOf(" - ");
    if (sep <= 0) continue;
    const rawId = line.slice(0, sep).trim();
    if (/\s/u.test(rawId) || rawId.toLowerCase() === CURSOR_AUTO_MODEL) continue;
    const id = cursorModelFamily(rawId);
    if (families.has(id) || checkModel("cursor", id) !== null) continue;
    const label = stripTrailing(line.slice(sep + 3).replace(/\s+/gu, " ").replace(TRAILING_MARKER_RE, "").trim(), LABEL_VARIANT_RE);
    if (label === "") continue;
    families.set(id, { id, label: truncateChars(label, MAX_CATALOG_LABEL_CHARS), description: null, efforts: [] });
  }
  if (families.size === 0) return null;

  const base = bundledModelCatalog("cursor");
  const bundledFirst = [
    ...base.models.flatMap((m) => families.get(m.id) ?? []),
    ...[...families.values()].filter((m) => !base.models.some((b) => b.id === m.id)),
  ];
  return {
    ...base,
    source: "vendor",
    models: bundledFirst.slice(0, MAX_CATALOG_MODELS),
    defaultEfforts: [],
    defaultModel: "Auto",
    defaultModelId: CURSOR_AUTO_MODEL,
  };
}

function extractModelsText(raw: unknown): string | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  if (typeof obj.modelsText === "string") return obj.modelsText;
  return null;
}

export function parseStatusAvailability(statusJson: unknown): VendorAvailability | null {
  const obj = asRecord(statusJson);
  if (!obj) return null;
  if (obj.isAuthenticated === true || obj.authenticated === true || obj.loggedIn === true) return "available";
  if (obj.isAuthenticated === false || obj.authenticated === false || obj.loggedIn === false) return "signed_out";
  const status = typeof obj.status === "string" ? obj.status.trim().toLowerCase() : "";
  if (status === "authenticated" || status === "logged_in") return "available";
  if (status === "unauthenticated" || status === "logged_out" || status === "not_logged_in") {
    return "signed_out";
  }
  return null;
}

export const cursorCatalogProbe: VendorCatalogProbe = {
  parse(raw: unknown): ModelCatalog | null {
    const text = extractModelsText(raw);
    if (text === null) return null;
    return parseCursorModelsText(text);
  },

  availabilityOf(raw: unknown): VendorAvailability {
    const obj = asRecord(raw);
    if (!obj) return "unknown";

    const fromStatus = parseStatusAvailability(obj.statusJson);
    if (fromStatus !== null) return fromStatus;

    for (const errField of [obj.statusError, obj.modelsError]) {
      if (typeof errField === "string" && errField.trim() !== "") {
        if (/\bENOENT\b/u.test(errField)) return "not_installed";
        if (vendorFailureOf(errField, "cursor")?.kind === "auth") return "signed_out";
      }
    }

    const modelsText = extractModelsText(raw);
    if (modelsText !== null && parseCursorModelsText(modelsText) !== null) {
      return "available";
    }
    return "unknown";
  },

  availabilityOfError(error: unknown): VendorAvailability {
    return defaultAvailabilityOfError("cursor", error);
  },
};

interface CommandRunResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
}

function runCursorSubcommand(
  executablePath: string,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
  timeoutMs = MODEL_CATALOG_TIMEOUT_MS,
): Promise<CommandRunResult> {
  if (signal.aborted) {
    return Promise.reject(new Error("cursor catalog query aborted"));
  }

  return new Promise<CommandRunResult>((resolve, reject) => {
    let settled = false;
    const finishResolve = (res: CommandRunResult) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(res);
    };
    const finishReject = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    let child: ChildProcess;
    let detached = true;
    try {
      const spawned = spawnOwnedProcess(executablePath, [...args], {
        cwd,
        env: buildChildEnv(env, { NO_COLOR: "1" }),
        stdio: ["ignore", "pipe", "pipe"],
      });
      child = spawned.child;
      detached = spawned.detached;
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)));
      return;
    }

    if (!child.stdout || !child.stderr) {
      reject(new Error("cursor probe stdio unavailable"));
      return;
    }

    trackChild(child, "probe:cursor", { detached });

    let stdout = "";
    let stdoutBytes = 0;
    let stderr = "";

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (stdoutBytes >= CURSOR_PROBE_MAX_STDOUT_BYTES) return;
      const bytes = Buffer.byteLength(chunk, "utf8");
      if (stdoutBytes + bytes <= CURSOR_PROBE_MAX_STDOUT_BYTES) {
        stdout += chunk;
        stdoutBytes += bytes;
      } else {
        const remain = Math.max(0, CURSOR_PROBE_MAX_STDOUT_BYTES - stdoutBytes);
        stdout += Buffer.from(chunk, "utf8").subarray(0, remain).toString("utf8");
        stdoutBytes = CURSOR_PROBE_MAX_STDOUT_BYTES;
      }
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-STDERR_TAIL_CHARS);
    });

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      void killChildAndWait(child).finally(() => reject(new Error("cursor catalog query aborted")));
    };
    signal.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      void killChildAndWait(child).finally(() =>
        reject(new Error(`cursor ${args[0] ?? "probe"} timed out after ${timeoutMs}ms`)),
      );
    }, timeoutMs);
    timer.unref();

    const cleanup = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    };

    child.once("error", (err) => {
      finishReject(err instanceof Error ? err : new Error(String(err)));
    });

    const drained = Promise.all([streamClosed(child.stdout), streamClosed(child.stderr)]);
    child.once("exit", (code, sig) => {
      termGroupAfterExit(child);
      const drainTimer = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
      }, 200);
      drainTimer.unref();
      void drained.then(() => {
        clearTimeout(drainTimer);
        if (code !== 0) {
          const detail = stderr.trim() || stdout.trim().slice(0, STDERR_TAIL_CHARS) || `exit=${code} signal=${sig}`;
          finishReject(new Error(`cursor-agent ${args.join(" ")} failed: ${detail}`));
          return;
        }
        finishResolve({ stdout, stderr, exitCode: code });
      });
    });
  });
}

export function createCursorCatalogSource(
  options: VendorCatalogSourceOptions & { timeoutMs?: number },
): VendorCatalogSource {
  const timeoutMs = options.timeoutMs ?? MODEL_CATALOG_TIMEOUT_MS;

  return {
    installed: options.installed,
    fingerprint: options.fingerprint,
    parse: cursorCatalogProbe.parse,
    availabilityOf: cursorCatalogProbe.availabilityOf,
    availabilityOfError: cursorCatalogProbe.availabilityOfError,
    async query(signal: AbortSignal): Promise<CursorCatalogRaw> {
      const exePath = typeof options.path === "function" ? options.path() : options.path;
      const env = typeof options.env === "function" ? options.env() : (options.env ?? process.env);
      const [modelsSettled, statusSettled] = await Promise.allSettled([
        runCursorSubcommand(exePath, ["models"], options.cwd, env, signal, timeoutMs),
        runCursorSubcommand(exePath, ["status", "--format", "json"], options.cwd, env, signal, timeoutMs),
      ]);

      const modelsText = modelsSettled.status === "fulfilled" ? modelsSettled.value.stdout : null;
      const modelsError =
        modelsSettled.status === "rejected"
          ? modelsSettled.reason instanceof Error
            ? modelsSettled.reason.message
            : String(modelsSettled.reason)
          : null;

      let statusJson: unknown = null;
      let statusError: string | null = null;
      if (statusSettled.status === "fulfilled") {
        const parsed = parseJsonOutput(statusSettled.value.stdout);
        if (parsed.ok) {
          statusJson = parsed.value;
        } else {
          statusError = statusSettled.value.stderr.trim() || statusSettled.value.stdout.trim() || "invalid status json";
        }
      } else {
        statusError =
          statusSettled.reason instanceof Error ? statusSettled.reason.message : String(statusSettled.reason);
      }

      if (modelsText === null && statusJson === null) {
        const primaryErr = modelsSettled.status === "rejected" ? modelsSettled.reason : statusError;
        throw primaryErr instanceof Error ? primaryErr : new Error(String(primaryErr ?? "cursor probe failed"));
      }

      return {
        modelsText,
        statusJson,
        modelsError,
        statusError,
      };
    },
  };
}
