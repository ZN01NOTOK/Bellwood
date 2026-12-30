import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const failures = new Set("unreachable requestTimeout connectFailed refused ioTimeout reset requestIo requestOther bodyTimeout bodyRead conflict".split(" "));
const phases = new Set((
  [...failures].join(" ") + " " +
  "runner ready rejected integrityStart integrityDone health healthy preflight spawn budget poll probe verified exchange exchanged running timeout " +
  "node evaluation importsDone host store stored migration migrated manifest manifestDone newSql newSqlDone acl aclDone agent agentListen agentListening agentDone " +
  "cleanup cleaned pm pmWait pmWaitDone pmCreate pmCreated pmDone token tokenDone mesh meshDone admin denyPipe pipeSecured adminDone ui listen listening uiDone status " +
  "InvalidArgs InvalidContract Json Io RuntimeIntegrityFailed SpawnFailed PortConflict StartupTimedOut PrematureExit RedirectBlocked AuthExchangeFailed " +
  "HealthCheckFailed ExternalManagedCannotRestart CancelledByNewerGeneration UnexpectedState"
).split(" "));

export function collect(dir, origin) {
  const cases = [];
  const launches = new Map();
  let invalid = 0;
  for (const file of readdirSync(dir, { withFileTypes: true })) {
    if (!file.isFile()) { invalid++; continue; }
    const match = /^(-?[0-9_]+)\.(\d+)\.(client|runner|daemon|probe)$/.exec(file.name);
    if (!match && file.name !== "cases") { invalid++; continue; }
    const lines = readFileSync(join(dir, file.name), "utf8").trim().split(/\r?\n/);
    if (!match) {
      for (const row of lines) {
        if (!/^-?\d+(?:_\d+)* (e2e|work|unit) (b1|persona|worktree|case) (passed|failed|skipped|pending) (0|\d{13}) \d{1,8} (None|AssertionError|Error|TypeError|TimeoutError|Other)$/.test(row)) {
          invalid++;
          continue;
        }
        const [id, group, target, state, start, duration, error] = row.split(" ");
        cases.push({ id, group, target, state, start: +start ? +start - origin : null, ms: +duration, error });
      }
      continue;
    }
    const [, id, ordinal, source] = match;
    const key = id + "." + ordinal;
    if (!launches.has(key)) launches.set(key, { id, ordinal: +ordinal, streams: {} });
    let previous;
    const events = [];
    for (const line of lines) {
      const [stamp, phase, extra] = line.split(" ");
      const exit = source === "client" && /^(signal|exit=-?\d{1,10})$/.test(phase);
      if (!/^\d{13}$/.test(stamp) || extra !== undefined || !(phases.has(phase) || exit)) { invalid++; continue; }
      const at = +stamp - origin;
      events.push([phase, at, previous === undefined ? null : at - previous]);
      previous = at;
    }
    launches.get(key).streams[source] = events;
  }
  for (const launch of launches.values()) {
    const { probe = [], daemon = [] } = launch.streams;
    const begin = probe.find(([p]) => p === "budget")?.[1];
    const end = probe.find(([p]) => ["verified", "timeout", "conflict"].includes(p));
    if (begin === undefined || !end) continue;
    const [outcome, at] = end;
    const lastAttempt = probe.findLast(([p]) => p === "probe" || failures.has(p))?.[0];
    const lastFailure = failures.has(lastAttempt) ? lastAttempt : null;
    const lastDaemon = daemon.findLast(([, t]) => t <= at)?.[0] ?? null;
    const concurrent = cases.filter(c => c.id !== launch.id && c.start !== null &&
      c.start < at && c.start + c.ms > begin && c.ms > 0).map(c => c.id);
    launch.wait = { outcome, ms: at - begin, lastFailure, lastDaemon, concurrent };
  }
  return { cases, launches: [...launches.values()], invalid };
}

const e2e = "real-cli-e2e";
const work = "real-cli-worktree";
const six = ["server", "isolation-and-vendors", "prefix-cache", "protocol-snapshot", e2e, work];
const runs = [
  ["01-head", "H", six, 68],
  ["02-base", "B", six, 68],
  ["03-e2e", "H", [e2e], 22],
  ["04-worktree", "H", [work], 11],
];

export function run(execute) {
  const output = resolve("timings");
  mkdirSync(output);
  let failed = false;
  for (const [name, cwd, files, count] of runs) {
    const dir = resolve("ticks-" + name);
    mkdirSync(dir);
    const args = files.map(file => "test/mock-llm/" + file + ".test.ts");
    const origin = Date.now();
    const start = performance.now();
    let result;
    try { result = execute(cwd, dir, args); } catch { result = { status: null, error: true }; }
    const ms = Math.round(performance.now() - start);
    const report = { exit: result.status, ms, error: result.error ? "LaunchError" : result.signal ? "Signal" : "None" };
    try {
      Object.assign(report, collect(dir, origin));
      const { cases, launches, invalid } = report;
      const required = [...(files.includes(e2e) ? ["b1","persona"] : []), ...(files.includes(work) ? ["worktree"] : [])];
      report.complete = cases.length === count && new Set(cases.map(c => c.id)).size === count && !invalid &&
        !cases.some(c => c.state === "pending") &&
        cases.filter(c => c.group === "e2e").length === (files.includes(e2e) ? 22 : 0) &&
        cases.filter(c => c.group === "work").length === (files.includes(work) ? 11 : 0) &&
        required.every(target => cases.some(c => c.target === target && c.state !== "skipped" && c.start !== null && launches.some(l => l.id === c.id))) &&
        launches.every(({ id, streams: s, wait }) => cases.some(c => c.id === id) &&
          !!wait && s.client?.some(([p]) => p === "signal" || p.startsWith("exit=")) &&
          (wait.outcome !== "timeout" || (wait.lastFailure && s.runner?.some(([p]) => p === "StartupTimedOut"))) &&
          s.client?.some(([p]) => p === "rejected" || (p === "ready" &&
            s.probe?.some(([v]) => v === "verified") && s.runner?.some(([v]) => v === "healthy") &&
            s.daemon?.some(([v]) => v === "listening"))) &&
          s.daemon?.some(([p]) => p === "node") && s.probe?.some(([p]) => p === "budget") && s.runner?.length > 0);
    } catch {
      report.complete = false;
      report.capture = "ReadError";
    }
    writeFileSync(join(output, name + ".json"), JSON.stringify(report) + "\n");
    console.log(name, report.exit, ms, report.cases?.length ?? 0, report.complete);
    if (report.exit !== 0 || !report.complete || report.cases.some(c => c.state === "failed")) failed = true;
  }
  return failed ? 1 : 0;
}

if (import.meta.main) {
  if (process.platform !== "win32") throw new Error("Windows only");
  process.exitCode = run((cwd, dir, files) => spawnSync("cmd.exe",
    ["/d", "/c", "pnpm exec vitest run --project=node " + files.join(" ") + " --reporter=./reporter.mjs"],
    { cwd, env: { ...process.env, BW_CLOCK: dir }, stdio: "ignore", windowsHide: true }));
}
