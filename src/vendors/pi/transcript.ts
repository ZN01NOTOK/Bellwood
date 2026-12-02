// pi encodes the realpath of cwd (/var -> --private-var-...).
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { isFile, listDir, safeId, type TranscriptRef, type TranscriptRoots } from "../../daemon/driver/transcript-files.ts";
import { MAX_PI_SESSION_SUBDIRS_SCAN } from "./limits.ts";

function readPiEnv(
  env: Readonly<Record<string, string | undefined>>,
  key: string,
  caseInsensitive: boolean,
): string | undefined {
  const direct = env[key];
  if (typeof direct === "string" && direct.trim() !== "") return direct.trim();
  if (!caseInsensitive) return undefined;
  const lower = key.toLowerCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === lower && typeof v === "string" && v.trim() !== "") return v.trim();
  }
  return undefined;
}

function expandTilde(raw: string, home: string): string {
  if (raw === "~") return home;
  if (raw.startsWith("~/") || raw.startsWith("~\\")) return join(home, raw.slice(2));
  return raw;
}

// pi encodes cwd as --<path with / \ : replaced by ->--.
export function piSessionDirName(cwd: string): string {
  const stripped = cwd.replace(/^[/\\]+/, "");
  const encoded = stripped.replace(/[/\\:]/g, "-");
  return `--${encoded}--`;
}

export function piSessionsRoot(roots: TranscriptRoots = {}): string {
  const env = roots.env ?? process.env;
  const home = roots.home ?? homedir();
  const caseInsensitive = process.platform === "win32" || /^[A-Za-z]:/.test(home);
  const explicitSessionDir = readPiEnv(env, "PI_CODING_AGENT_SESSION_DIR", caseInsensitive);
  if (explicitSessionDir !== undefined) {
    return expandTilde(explicitSessionDir, home);
  }
  const explicitAgentDir = readPiEnv(env, "PI_CODING_AGENT_DIR", caseInsensitive);
  const configDir = explicitAgentDir !== undefined ? expandTilde(explicitAgentDir, home) : join(home, ".pi", "agent");
  return join(configDir, "sessions");
}

function realpathWithDeletedTail(target: string): string | null {
  if (!target) return null;
  const tail: string[] = [];
  let cur = target;
  for (let depth = 0; depth < 32; depth++) {
    try {
      const resolved = realpathSync(cur);
      return tail.length === 0 ? resolved : join(resolved, ...tail.reverse());
    } catch {
      const parent = dirname(cur);
      if (parent === cur) return null;
      tail.push(basename(cur));
      cur = parent;
    }
  }
  return null;
}

function findSessionFilesInDir(dir: string, id: string): string[] {
  const suffix = `_${id}.jsonl`;
  const exact = `${id}.jsonl`;
  return listDir(dir)
    .filter((name) => name === exact || name.endsWith(suffix))
    .sort()
    .reverse()
    .map((name) => join(dir, name))
    .filter((file) => isFile(file));
}

export function piSessionFiles(ref: TranscriptRef, roots: TranscriptRoots = {}): string[] {
  const id = ref.vendorSessionId;
  if (!safeId(id)) return [];
  const env = roots.env ?? process.env;
  const home = roots.home ?? homedir();
  const caseInsensitive = process.platform === "win32" || /^[A-Za-z]:/.test(home);
  const explicitSessionDir = readPiEnv(env, "PI_CODING_AGENT_SESSION_DIR", caseInsensitive) !== undefined;
  const sessionsRoot = piSessionsRoot(roots);
  const candidateDirs: string[] = [];
  // Explicit PI_CODING_AGENT_SESSION_DIR makes pi write flat jsonl files directly in that directory.
  if (explicitSessionDir) candidateDirs.push(sessionsRoot);
  const addCandidate = (cwd: string | null) => {
    if (!cwd) return;
    const dir = join(sessionsRoot, piSessionDirName(cwd));
    if (!candidateDirs.includes(dir)) candidateDirs.push(dir);
  };
  addCandidate(realpathWithDeletedTail(ref.cwd));
  addCandidate(ref.cwd);

  const found: string[] = [];
  for (const dir of candidateDirs) {
    for (const file of findSessionFilesInDir(dir, id)) {
      if (!found.includes(file)) found.push(file);
    }
  }
  if (found.length > 0) return found;

  const subdirs = listDir(sessionsRoot).slice(0, MAX_PI_SESSION_SUBDIRS_SCAN);
  for (const sub of subdirs) {
    const dir = join(sessionsRoot, sub);
    if (candidateDirs.includes(dir)) continue;
    for (const file of findSessionFilesInDir(dir, id)) {
      if (!found.includes(file)) found.push(file);
    }
  }
  return found;
}

export function piTranscriptPath(ref: TranscriptRef, roots: TranscriptRoots = {}): string | null {
  return piSessionFiles(ref, roots)[0] ?? null;
}
