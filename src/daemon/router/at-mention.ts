import { isDeviceId, type PmDigestEntry } from "../../shared/index.ts";
import type { DigestFetchResult, RouterTargetPort } from "./target-port.ts";

type Source = { port: RouterTargetPort; result: DigestFetchResult };
type Match = { port: RouterTargetPort; pm: PmDigestEntry };
type Resolution = ({ kind: "matched"; bodyStart: number } & Match) | { kind: "error"; message: string } | { kind: "fallthrough" };

const choose = "请在总助输入框键入 @，从列表选择项目后重新发送";

function matches(pm: PmDigestEntry, query: string) {
  return [pm.name, pm.project?.name, `#${pm.pmId}`, `pm#${pm.pmId}`, pm.project && `project#${pm.project.id}`]
    .some((name) => name && name.trim().toLowerCase() === query);
}

export function resolveAtMention(text: string, fleet: readonly Source[]): Resolution {
  const parsed = /^\s*@([^\s/]+)(?:\/([^\s]+))?\s+([\s\S]+)$/.exec(text);
  if (!parsed || !parsed[3]!.trim()) return { kind: "fallthrough" };
  const prefix = parsed[1]!.toLowerCase();
  const suffix = parsed[2]?.toLowerCase();
  const raw = text.trimStart().slice(1).toLowerCase();
  const alias = prefix === "self" || prefix === "本机";
  const named = suffix ? fleet.filter(({ port }) =>
    (alias && port.isLocal) || port.deviceId.toLowerCase() === prefix || port.deviceName.trim().toLowerCase() === prefix,
  ) : [];
  const reject = (reason: string): Resolution => ({ kind: "error", message: `${reason}，${choose}` });
  if (suffix && isDeviceId(prefix) && !named.some(({ port }) => port.deviceId.toLowerCase() === prefix)) {
    return reject("无法确认指定设备");
  }
  if (fleet.some(({ port }) => {
    const name = port.deviceName.trim().toLowerCase();
    return /[\s/]/.test(name) && raw.startsWith(`${name}/`);
  })) return reject("设备名含空格或斜线");

  const query = suffix && !named.length ? `${prefix}/${suffix}` : suffix ?? prefix;
  const body = named.length ? raw.slice(prefix.length + 1) : raw;
  const found = new Map<string, Match>();
  const incomplete: string[] = [];
  for (const { port, result } of named.length ? named : fleet) {
    if (!result.online || result.stale || !result.digest || result.digest.omittedPms) incomplete.push(port.deviceName);
    if (!result.online || !result.digest) continue;
    for (const pm of result.digest.pms) {
      if ([pm.name, pm.project?.name].some((name) => name && /\s/.test(name.trim()) && body.startsWith(name.trim().toLowerCase() + " "))) {
        return reject("目标名含空格");
      }
      if (matches(pm, query)) found.set(`${port.deviceId}:${pm.pmId}:${pm.project?.id ?? ""}`, { port, pm });
    }
  }
  if (found.size > 1) return reject("找到多个同名目标");
  const explicitTag = /^(?:pm|project)?#\d+$/.test(query);
  if (incomplete.length && (!suffix || named.length || found.size)) {
    return reject(`设备离线或项目列表不完整（${incomplete.join("、")}）`);
  }
  for (const match of found.values()) return { kind: "matched", ...match, bodyStart: text.length - parsed[3]!.length };
  if (named.length || explicitTag) return reject("找不到指定项目或项目经理");
  return { kind: "fallthrough" };
}
