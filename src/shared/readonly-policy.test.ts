import { describe, expect, it } from "vitest";
import {
  READONLY_SECRET_GLOBS,
  READONLY_SECRET_HOME_PATHS,
  buildReadonlyPolicy,
  connectorToolAllowed,
  type ReadonlyPolicy,
} from "./readonly-policy.ts";

const policy = (connectors: Partial<ReadonlyPolicy["connectors"]> = {}) => buildReadonlyPolicy({ homeDir: "/Users/u", stateDir: "/Users/u/.agent-hub/state", connectors, env: {} });

describe("connectorToolAllowed：连接器按 readOnlyHint 自动放行，补充/排除手动调", () => {
  it("readOnlyHint 放行；没标记（没有 annotations、空对象、readOnlyHint 为 false）一律拒", () => {
    expect(connectorToolAllowed(policy(), "slack", "search", { readOnlyHint: true })).toBe(true);
    expect(connectorToolAllowed(policy(), "jenkins", "get_build", undefined)).toBe(false);
    expect(connectorToolAllowed(policy(), "jenkins", "get_build", null)).toBe(false);
    expect(connectorToolAllowed(policy(), "jenkins", "get_build", {})).toBe(false);
    expect(connectorToolAllowed(policy(), "slack", "send", { readOnlyHint: false })).toBe(false);
  });

  it("destructive 的拒，即使同时标了 readOnlyHint", () => {
    expect(connectorToolAllowed(policy(), "x", "drop", { readOnlyHint: false, destructiveHint: true })).toBe(false);
    expect(connectorToolAllowed(policy(), "x", "weird", { readOnlyHint: true, destructiveHint: true })).toBe(false);
  });

  it("allows explicit rules for unannotated tools and rejects negative read-only hints", () => {
    const p = policy({ extraAllow: ["jenkins/get_build"] });
    expect(connectorToolAllowed(p, "jenkins", "get_build", undefined)).toBe(true);
    expect(connectorToolAllowed(p, "jenkins", "build_item", undefined)).toBe(false);
    expect(connectorToolAllowed(p, "other", "get_build", undefined)).toBe(false);
    expect(connectorToolAllowed(policy({ extraAllow: ["x/y"] }), "x", "y", { readOnlyHint: false })).toBe(false);
  });

  it("deny 压过 extraAllow 和 readOnlyHint", () => {
    const p = policy({ extraAllow: ["jenkins/*"], deny: ["jenkins/run_groovy_script", "slack/slack_read_file"] });
    expect(connectorToolAllowed(p, "jenkins", "get_build", undefined)).toBe(true);
    expect(connectorToolAllowed(p, "jenkins", "run_groovy_script", undefined)).toBe(false);
    expect(connectorToolAllowed(p, "slack", "slack_read_file", { readOnlyHint: true })).toBe(false);
    expect(connectorToolAllowed(p, "slack", "slack_read_channel", { readOnlyHint: true })).toBe(true);
  });

  it("服务器/* 通配：补充和排除都认；* 当服务器名也行；没有斜杠的当整个服务器", () => {
    expect(connectorToolAllowed(policy({ extraAllow: ["pdf-viewer/*"] }), "pdf-viewer", "anything", undefined)).toBe(true);
    expect(connectorToolAllowed(policy({ extraAllow: ["pdf-viewer"] }), "pdf-viewer", "anything", undefined)).toBe(true);
    expect(connectorToolAllowed(policy({ deny: ["rea/*"] }), "rea", "open_binary", { readOnlyHint: true })).toBe(false);
    expect(connectorToolAllowed(policy({ deny: ["*/delete_all"] }), "any", "delete_all", { readOnlyHint: true })).toBe(false);
    expect(connectorToolAllowed(policy({ deny: ["rea/*"] }), "reax", "x", { readOnlyHint: true })).toBe(true);
  });
});

describe("buildReadonlyPolicy：密钥清单", () => {
  it("主目录下的密钥按主目录展开；数据目录不逐个列（整个按读边界禁读）", () => {
    const p = policy();
    expect(p.secretPaths).toContain("/Users/u/.ssh");
    expect(p.secretPaths).toContain("/Users/u/.config/gh");
    expect(p.secretPaths).toContain("/Users/u/.codex/auth.json");
    expect(p.secretPaths).toContain("/Users/u/.claude/.credentials.json");
    expect(p.secretPaths).toContain("/Users/u/.gemini/oauth_creds.json");
    expect(p.secretPaths).toContain("/Users/u/Library/Keychains");
    expect(p.secretPaths).toHaveLength(READONLY_SECRET_HOME_PATHS.length);
    expect(p.secretPaths.every((x) => x.startsWith("/") && !x.includes("~"))).toBe(true);
  });

  it("凭据清单（和分享共用）和厂商的令牌文件都在禁读里", () => {
    const secrets = [
      ".azure", ".config/hub", ".password-store", "Library/Cookies", ".local/share/keyrings", ".config/google-chrome", ".config/chromium", ".mozilla", ".zsh_history", ".bash_history",
      ".claude.json", ".claude/.credentials.json", ".codex/auth.json", ".codex/.credentials.json", ".gemini/oauth_creds.json", ".gemini/mcp-oauth-tokens.json",
    ];
    const p = policy();
    for (const rel of secrets) expect(p.secretPaths, rel).toContain(`/Users/u/${rel}`);
  });

  it("厂商主目录被环境变量改走（KIMI_CODE_HOME、CODEX_HOME）时，生效目录下的密钥也禁读，默认目录照旧", () => {
    const p = buildReadonlyPolicy({ homeDir: "/Users/u", stateDir: "/s", env: { KIMI_CODE_HOME: "/data/kimi", CODEX_HOME: "/data/codex " } });
    for (const rel of ["mcp.json", "credentials", "credentials/mcp", "config.toml", "plugins/installed.json"]) {
      expect(p.secretPaths, rel).toContain(`/data/kimi/${rel}`);
      expect(p.secretPaths, rel).toContain(`/Users/u/.kimi-code/${rel}`);
    }
    expect(p.secretPaths).toContain("/data/codex/auth.json");
    expect(new Set(p.secretPaths).size).toBe(p.secretPaths.length);
  });

  it("expands tilde overrides and matches Windows configHome env vars case-insensitively across all vendors", () => {
    const posixPolicy = buildReadonlyPolicy({
      homeDir: "/Users/u",
      stateDir: "/s",
      env: {
        PI_CODING_AGENT_DIR: "~/custom-pi",
        CODEX_HOME: "~/custom-codex",
        KIMI_CODE_HOME: "~/custom-kimi",
        DSH_HOME: "~/custom-dsh",
      },
    });
    expect(posixPolicy.secretPaths).toContain("/Users/u/custom-pi/auth.json");
    expect(posixPolicy.secretPaths).toContain("/Users/u/custom-pi/models.json");
    expect(posixPolicy.secretPaths).toContain("/Users/u/custom-codex/auth.json");
    expect(posixPolicy.secretPaths).toContain("/Users/u/custom-kimi/credentials");
    expect(posixPolicy.secretPaths).toContain("/Users/u/custom-dsh/.credentials.yaml");
    expect(posixPolicy.secretPaths.some((p) => p.includes("~"))).toBe(false);

    const winPolicy = buildReadonlyPolicy({
      homeDir: "C:\\Users\\alice",
      stateDir: "C:\\Users\\alice\\.agent-hub\\state",
      env: {
        pi_coding_agent_dir: "D:\\pi-profile",
        codex_home: "~\\custom-codex",
        kimi_code_home: "~/custom-kimi",
        dsh_home: "E:\\dsh-profile\\",
      },
    });
    expect(winPolicy.secretPaths).toContain("D:\\pi-profile\\auth.json");
    expect(winPolicy.secretPaths).toContain("D:\\pi-profile\\models.json");
    expect(winPolicy.secretPaths).toContain("C:\\Users\\alice\\custom-codex\\auth.json");
    expect(winPolicy.secretPaths).toContain("C:\\Users\\alice\\custom-kimi\\credentials");
    expect(winPolicy.secretPaths).toContain("E:\\dsh-profile\\.credentials.yaml");
    expect(winPolicy.secretPaths.some((p) => p.includes("~") || p.includes("/"))).toBe(false);
  });

  it("hub.sqlite 和日志不在禁读里（排查要读：库里没有现行令牌，查证见 readonly-policy.ts）；通配含 .env 和私钥", () => {
    const p = policy();
    expect(p.secretPaths.some((x) => /hub\.sqlite|logs/.test(x))).toBe(false);
    expect(p.secretPaths).not.toContain("/Users/u/.agent-hub/state");
    expect(p.secretGlobs).toEqual([...READONLY_SECRET_GLOBS]);
    expect(p.secretGlobs).toEqual(expect.arrayContaining(["**/.env", "**/id_rsa*", "**/*.pem"]));
  });

  it("主目录带尾部斜杠也行；连接器默认空；每次返回新对象，改了不影响下一次", () => {
    expect(buildReadonlyPolicy({ homeDir: "/Users/u/", stateDir: "/s/" }).secretPaths).toContain("/Users/u/.ssh");
    const a = policy();
    expect(a.connectors).toEqual({ extraAllow: [], deny: [] });
    a.connectors.deny.push("x/y");
    a.secretGlobs.length = 0;
    const b = policy();
    expect(b.connectors.deny).toEqual([]);
    expect(b.secretGlobs.length).toBeGreaterThan(0);
  });
});

describe("只读 Worker 读权限与项目经理一致", () => {
  const dataDir = "/Users/u/.agent-hub";
  const readScope = { dataDir, readable: [`${dataDir}/state/launch/7`], connectable: [`${dataDir}/run/hub.sock`] };

  it("策略不带任何读侧边界：没有数据目录读边界、禁读清单或记忆隔离，只剩写侧受保护根", () => {
    const p = buildReadonlyPolicy({ homeDir: "/Users/u", stateDir: `${dataDir}/state`, protectedRoots: [dataDir] });
    expect(Object.keys(p).sort()).toEqual(["connectors", "protectedRoots", "secretGlobs", "secretPaths", "stateDir"]);
    expect(p.protectedRoots).toEqual([dataDir]);
  });

  it("Windows 受限令牌降级要用的读授权原样透传，其他平台不带", () => {
    const acl = { readScope, isolatedReadDir: { root: "/tmp/bw-scmem-x", allow: "/tmp/bw-scmem-x/a" } };
    expect(buildReadonlyPolicy({ homeDir: "/Users/u", stateDir: `${dataDir}/state`, workerReadBoundary: acl }).workerReadBoundary).toEqual(acl);
    expect(buildReadonlyPolicy({ homeDir: "/Users/u", stateDir: `${dataDir}/state` })).not.toHaveProperty("workerReadBoundary");
  });
});
