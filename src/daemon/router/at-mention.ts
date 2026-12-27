import { isDeviceId, type PmDigestEntry } from "../../shared/index.ts";
import type { DigestFetchResult, RouterTargetPort } from "./target-port.ts";

type Source = { port: RouterTargetPort; result: DigestFetchResult };
type Match = { port: RouterTargetPort; pm: PmDigestEntry };
type Resolution = ({ kind: "matched"; bodyStart: number } & Match) | { kind: "error"; message: string } | { kind: "fallthrough" };

const choose = "请在总助输入框键入 @，从列表选择项目后重新发送";

export function resolveAtMention(text: string, fleet: readonly Source[]): Resolution {
  const parsed = /^\s*@([^\s/]+)(?:\/([^\s]+))?\s+([\s\S]+)$/.exec(text);
  if (!parsed || !parsed[3]!.trim()) return { kind: "fallthrough" };
  const prefix = parsed[1]!.toLowerCase();
  const suffix = parsed[2]?.toLowerCase();
  const raw = text.trimStart().slice(1).toLowerCase();
  const alias = prefix === "self" || prefix === "本机";
  const exact = ({ port }: Source) => alias ? port.isLocal : port.deviceId.toLowerCase() === prefix;
  const identity = alias || isDeviceId(prefix) || fleet.some(exact);
  const named = suffix ? fleet.filter(source => exact(source) || source.port.deviceName.trim().toLowerCase() === prefix) : [];
  const reject = (reason: string): Resolution => ({ kind: "error", message: `${reason}，${choose}` });
  if (suffix && identity && !named.some(exact)) {
    return reject("无法确认指定设备");
  }
  if (fleet.some(({ port }) => {
    const name = port.deviceName.trim().toLowerCase();
    return /[\s/]/.test(name) && raw.startsWith(`${name}/`);
  })) return reject("设备名含空格或斜线");

  const query = suffix && !named.length ? `${prefix}/${suffix}` : suffix ?? prefix;
  const explicitTag = /^(?:pm|project)?#\d+$/.test(query);
  const body = named.length ? raw.slice(prefix.length + 1) : raw;
  const found = new Map<string, Match>();
  const incomplete: string[] = [];
  for (const source of named.length ? named : fleet) {
    const { port, result } = source;
    if (!result.online || result.stale || !result.digest || result.digest.omittedPms) incomplete.push(port.deviceName);
    if (!result.online || !result.digest) continue;
    for (const pm of result.digest.pms) {
      const names = [pm.name, pm.project?.name].map(name => name?.trim().toLowerCase());
      if (names.some(name => name && /\s/.test(name) && body.startsWith(name + " "))) {
        return reject("目标名含空格");
      }
      const byTag = query === `#${pm.pmId}` || query === `pm#${pm.pmId}` || (pm.project && query === `project#${pm.project.id}`);
      if (!byTag && !names.includes(query)) continue;
      // A lookalike can make a mention ambiguous, but can never supply a missing identity.
      if ((suffix && identity && !exact(source)) || (explicitTag && !byTag)) return reject("名称与指定身份冲突");
      found.set(`${port.deviceId}:${pm.pmId}:${pm.project?.id ?? ""}`, { port, pm });
    }
  }
  if (found.size > 1) return reject("找到多个同名目标");
  if (incomplete.length && (!suffix || named.length || found.size)) {
    return reject(`设备离线或项目列表不完整（${incomplete.join("、")}）`);
  }
  for (const match of found.values()) return { kind: "matched", ...match, bodyStart: text.length - parsed[3]!.length };
  if (named.length || explicitTag) return reject("找不到指定项目或项目经理");
  return { kind: "fallthrough" };
}
