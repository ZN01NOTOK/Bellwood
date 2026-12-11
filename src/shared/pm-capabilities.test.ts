import { describe, expect, it } from "vitest";
import {
  EMPTY_CAPABILITY_LAYER,
  applyCapabilitiesPatch,
  applyCapabilityLayerPatch,
  capabilityEnabled,
  capabilityKey,
  capabilityLayerEmpty,
  capabilityPinned,
  blockedWorkerCapabilities,
  defaultCapabilityPolicy,
  layerCapabilityPolicy,
  parseWorkerCapabilitiesJson,
  pluginCapabilityKey,
  resolveSessionCapabilities,
  workerCapabilitiesJson,
  workerCapabilitiesOf,
  workerCapabilityPolicy,
  type CapabilityGroup,
  type CapabilityInventory,
  type CapabilityItem,
  type CapabilityLayer,
  type CapabilityPolicy,
} from "./pm-capabilities.ts";

function makeInventory(
  items: readonly CapabilityItem[],
  groups: readonly CapabilityGroup[] = [],
): CapabilityInventory {
  return {
    scannedAt: 1_000,
    items,
    groups,
    truncated: false,
  };
}

describe("capabilityEnabled", () => {
  it("有单独设置时用单独设置", () => {
    const policy: CapabilityPolicy = {
      base: { skill: "all", mcp: "none", connector: "all" },
      overrides: {
        "skill:aws-auth": false,
        "mcp:codegraph": true,
      },
    };
    expect(capabilityEnabled(policy, "skill:aws-auth")).toBe(false);
    expect(capabilityEnabled(policy, "mcp:codegraph")).toBe(true);
  });

  it("没有单独设置时按这一类的 base", () => {
    const policy: CapabilityPolicy = {
      base: { skill: "all", mcp: "none", connector: "none" },
      overrides: {},
    };
    expect(capabilityEnabled(policy, "skill:aws-auth")).toBe(true);
    expect(capabilityEnabled(policy, "mcp:codegraph")).toBe(false);
    expect(capabilityEnabled(policy, "connector:claude:claude.ai Gmail")).toBe(false);
  });
});

describe("applyCapabilitiesPatch", () => {
  it("不改入参，返回新 policy", () => {
    const baseObj = Object.freeze({ skill: "all" as const, mcp: "none" as const, connector: "all" as const });
    const overridesObj = Object.freeze({ "skill:a": false });
    const input: CapabilityPolicy = Object.freeze({ base: baseObj, overrides: overridesObj });

    const next = applyCapabilitiesPatch(input, { set: { "skill:b": false, "mcp:codegraph": true } });
    expect(next).not.toBe(input);
    expect(input).toEqual({
      base: { skill: "all", mcp: "none", connector: "all" },
      overrides: { "skill:a": false },
    });
    expect(next).toEqual({
      base: { skill: "all", mcp: "none", connector: "all" },
      overrides: { "mcp:codegraph": true, "skill:a": false, "skill:b": false },
    });
  });

  it("值和 base 相同的项从 overrides 去掉", () => {
    const first = applyCapabilitiesPatch(defaultCapabilityPolicy("pm"), {
      set: { "skill:aws-auth": false, "mcp:codegraph": false },
    });
    expect(first.overrides).toEqual({ "skill:aws-auth": false, "mcp:codegraph": false });

    const toggledBack = applyCapabilitiesPatch(first, {
      set: { "skill:aws-auth": true },
    });
    expect(toggledBack.overrides).toEqual({ "mcp:codegraph": false });
    expect("skill:aws-auth" in toggledBack.overrides).toBe(false);
  });

  it("set 给 null 去掉这一项的单独设置", () => {
    const policy: CapabilityPolicy = {
      base: { skill: "none", mcp: "all", connector: "all" },
      overrides: { "skill:aws-auth": true, "mcp:codegraph": false },
    };
    const next = applyCapabilitiesPatch(policy, { set: { "skill:aws-auth": null } });
    expect(next.overrides).toEqual({ "mcp:codegraph": false });
    expect(capabilityEnabled(next, "skill:aws-auth")).toBe(false);
  });

});

describe("两层继承：Project defaults 加项目自己的特例", () => {
  const defaults: CapabilityPolicy = {
    base: { skill: "all", mcp: "all", connector: "all" },
    overrides: { "mcp:codegraph": false, "skill:aws-auth": false },
  };

  it("空特例层原样继承 Project defaults", () => {
    expect(capabilityLayerEmpty(EMPTY_CAPABILITY_LAYER)).toBe(true);
    expect(layerCapabilityPolicy(defaults, EMPTY_CAPABILITY_LAYER)).toEqual(defaults);
  });

  it("项目钉住的单项盖过默认；钉住整类时这一类不再跟默认的单项走", () => {
    const layer: CapabilityLayer = { base: { skill: "none" }, overrides: { "mcp:codegraph": true, "skill:verify": true } };
    const policy = layerCapabilityPolicy(defaults, layer);
    expect(policy).toEqual({ base: { skill: "none", mcp: "all", connector: "all" }, overrides: { "skill:verify": true } });
    expect(capabilityEnabled(policy, "skill:aws-auth")).toBe(false);
    expect(capabilityEnabled(policy, "skill:other")).toBe(false);
    expect(capabilityEnabled(policy, "mcp:codegraph")).toBe(true);
    expect(capabilityPinned(layer, "skill:anything")).toBe(true);
    expect(capabilityPinned(layer, "mcp:codegraph")).toBe(true);
    expect(capabilityPinned(layer, "mcp:linear")).toBe(false);
  });

  it("拨成和继承一样的值就去掉特例，拨成不一样才钉住；null 直接去掉", () => {
    const pinned = applyCapabilityLayerPatch(defaults, EMPTY_CAPABILITY_LAYER, { set: { "mcp:codegraph": true, "mcp:linear": false, "skill:aws-auth": false } });
    expect(pinned).toEqual({ base: {}, overrides: { "mcp:codegraph": true, "mcp:linear": false } });
    const back = applyCapabilityLayerPatch(defaults, pinned, { set: { "mcp:codegraph": false, "mcp:linear": null } });
    expect(capabilityLayerEmpty(back)).toBe(true);
  });

  it("老数据里钉住整类的项目：单项按这一类的值判断是不是特例", () => {
    const legacy: CapabilityLayer = { base: { mcp: "none" }, overrides: {} };
    expect(applyCapabilityLayerPatch(defaults, legacy, { set: { "mcp:linear": false } }).overrides).toEqual({});
    expect(applyCapabilityLayerPatch(defaults, legacy, { set: { "mcp:linear": true } }).overrides).toEqual({ "mcp:linear": true });
  });

  it("默认后来改了，项目钉住的特例照旧生效", () => {
    const layer = applyCapabilityLayerPatch(defaults, EMPTY_CAPABILITY_LAYER, { set: { "mcp:codegraph": true } });
    const nextDefaults = applyCapabilitiesPatch(defaults, { set: { "mcp:codegraph": true } });
    expect(capabilityEnabled(layerCapabilityPolicy(nextDefaults, layer), "mcp:codegraph")).toBe(true);
    const offAgain = applyCapabilitiesPatch(nextDefaults, { set: { "mcp:codegraph": false } });
    expect(capabilityEnabled(layerCapabilityPolicy(offAgain, layer), "mcp:codegraph")).toBe(true);
  });
});

describe("resolveSessionCapabilities", () => {
  it("三类都是 all 且没有关掉的项时返回 null", () => {
    const inv = makeInventory([
      { key: "skill:aws-auth", kind: "skill", name: "aws-auth", description: "auth", groupId: "g", vendors: ["claude", "codex"], dir: "/s/aws-auth" },
      { key: "mcp:codegraph", kind: "mcp", name: "codegraph", description: null, groupId: "m", vendors: ["claude", "codex"] },
      { key: "connector:claude:claude.ai Gmail", kind: "connector", name: "Gmail", description: null, groupId: "c", vendors: ["claude"] },
    ]);
    expect(resolveSessionCapabilities(defaultCapabilityPolicy("pm"), inv, "claude")).toBeNull();
  });

  it("只算这家能看到的项", () => {
    const inv = makeInventory([
      { key: "skill:claude-only", kind: "skill", name: "claude-only", description: null, groupId: "g", vendors: ["claude"], dir: "/s/claude-only" },
      { key: "skill:shared", kind: "skill", name: "shared", description: null, groupId: "g", vendors: ["claude", "codex"], dir: "/s/shared" },
    ]);
    const policy = applyCapabilitiesPatch(defaultCapabilityPolicy("pm"), { set: { "skill:claude-only": false } });
    expect(resolveSessionCapabilities(policy, inv, "codex")).toBeNull();
    const claudeCaps = resolveSessionCapabilities(policy, inv, "claude");
    expect(claudeCaps?.deny.skills).toEqual(["claude-only"]);
  });

  it("连接器只算这家自己账号上的", () => {
    const inv = makeInventory([
      { key: "connector:claude:claude.ai Gmail", kind: "connector", name: "Gmail", description: null, groupId: "cc", vendors: ["claude"] },
      { key: "connector:codex:connector_gmail", kind: "connector", name: "Gmail", description: null, groupId: "cx", vendors: ["codex"] },
    ]);
    const policy = applyCapabilitiesPatch(defaultCapabilityPolicy("pm"), {
      set: {
        "connector:claude:claude.ai Gmail": false,
        "connector:codex:connector_gmail": false,
      },
    });
    expect(resolveSessionCapabilities(policy, inv, "claude")?.deny.connectors).toEqual(["claude.ai Gmail"]);
    expect(resolveSessionCapabilities(policy, inv, "codex")?.deny.connectors).toEqual(["connector_gmail"]);
  });

  it("插件默认关闭（Opt-in）：整包未开启时进 deny.plugins；开启 plugin:<vendor>:<id> 后全开，关单项时只禁该项且升级新增子项不复活", () => {
    const items: CapabilityItem[] = [
      { key: "skill:sales:call-prep", kind: "skill", name: "sales:call-prep", description: null, groupId: "p-skill", vendors: ["claude"], dir: "/p/call-prep", plugins: { claude: "sales@synced" } },
      { key: "mcp:plugin:sales:crm", kind: "mcp", name: "plugin:sales:crm", description: null, groupId: "p-mcp", vendors: ["claude"], plugins: { claude: "sales@synced" } },
      { key: "skill:global-one", kind: "skill", name: "global-one", description: null, groupId: "g-skill", vendors: ["claude"], dir: "/g/global-one" },
    ];
    const inv = makeInventory(items);

    const defaultOff = resolveSessionCapabilities(defaultCapabilityPolicy("pm"), inv, "claude");
    expect(defaultOff?.deny.plugins).toEqual(["sales@synced"]);
    expect(defaultOff?.deny.skills).toEqual(["sales:call-prep"]);
    expect(defaultOff?.deny.mcp).toEqual(["plugin:sales:crm"]);
    expect(defaultOff?.allow.skills).toEqual([{ name: "global-one", dir: "/g/global-one" }]);
    expect(defaultOff?.deny.pluginOf).toEqual({
      skills: { "sales:call-prep": "sales@synced" },
      mcp: { "plugin:sales:crm": "sales@synced" },
    });

    // Upgrading a disabled plugin with a new sub-item must keep the new item disabled.
    const upgradedInv = makeInventory([
      ...items,
      { key: "skill:sales:new-v2", kind: "skill", name: "sales:new-v2", description: null, groupId: "p-skill", vendors: ["claude"], dir: "/p/new-v2", plugins: { claude: "sales@synced" } },
    ]);
    expect(resolveSessionCapabilities(defaultCapabilityPolicy("pm"), upgradedInv, "claude")?.deny.skills).toEqual([
      "sales:call-prep",
      "sales:new-v2",
    ]);

    const optedIn = applyCapabilitiesPatch(defaultCapabilityPolicy("pm"), {
      set: { [pluginCapabilityKey("claude", "sales@synced")]: true },
    });
    expect(resolveSessionCapabilities(optedIn, inv, "claude")).toBeNull();

    const partialOff = applyCapabilitiesPatch(optedIn, {
      set: { "skill:sales:call-prep": false },
    });
    const resolvedPartial = resolveSessionCapabilities(partialOff, inv, "claude");
    expect(resolvedPartial?.deny.plugins).toEqual([]);
    expect(resolvedPartial?.deny.skills).toEqual(["sales:call-prep"]);
    expect(resolvedPartial?.deny.pluginOf.skills).toEqual({ "sales:call-prep": "sales@synced" });
  });

  it("存量项目（legacyPlugins）升级后插件开关保持升级前状态：未设置的插件照旧跟随 skill/mcp 基线，关掉的插件和单项可持久化", () => {
    const items: CapabilityItem[] = [
      { key: "skill:sales:call-prep", kind: "skill", name: "sales:call-prep", description: null, groupId: "p-skill", vendors: ["claude"], dir: "/p/call-prep", plugins: { claude: "sales@synced" } },
      { key: "mcp:plugin:sales:crm", kind: "mcp", name: "plugin:sales:crm", description: null, groupId: "p-mcp", vendors: ["claude"], plugins: { claude: "sales@synced" } },
    ];
    const inv = makeInventory(items);
    const plugin = pluginCapabilityKey("claude", "sales@synced");
    const legacyDefaults: CapabilityPolicy = { ...defaultCapabilityPolicy("default"), legacyPlugins: true };
    const legacy = layerCapabilityPolicy(legacyDefaults, EMPTY_CAPABILITY_LAYER);

    // Before the opt-in default this project saw every plugin item; the upgrade must not change that.
    expect(legacy.legacyPlugins).toBe(true);
    expect(capabilityEnabled(legacy, plugin)).toBe(true);
    expect(resolveSessionCapabilities(legacy, inv, "claude")).toBeNull();
    // A project created after the upgrade has no marker, so the same plugin starts off.
    const fresh = layerCapabilityPolicy(defaultCapabilityPolicy("default"), EMPTY_CAPABILITY_LAYER);
    expect(fresh.legacyPlugins).toBeUndefined();
    expect(capabilityEnabled(fresh, plugin)).toBe(false);
    expect(resolveSessionCapabilities(fresh, inv, "claude")?.deny.plugins).toEqual(["sales@synced"]);

    // A kind the project had switched off stays off for the plugin's items of that kind.
    const mcpNone = layerCapabilityPolicy(legacyDefaults, { base: { mcp: "none" }, overrides: {} });
    expect(resolveSessionCapabilities(mcpNone, inv, "claude")?.deny.mcp).toEqual(["plugin:sales:crm"]);
    expect(resolveSessionCapabilities(mcpNone, inv, "claude")?.deny.skills).toEqual([]);

    // Turning a plugin off sticks in a legacy project and turning it back on returns to the inherited state.
    const off = applyCapabilityLayerPatch(legacyDefaults, EMPTY_CAPABILITY_LAYER, { set: { [plugin]: false } });
    expect(off.overrides).toEqual({ [plugin]: false });
    const offPolicy = layerCapabilityPolicy(legacyDefaults, off);
    expect(resolveSessionCapabilities(offPolicy, inv, "claude")?.deny.plugins).toEqual(["sales@synced"]);
    expect(applyCapabilityLayerPatch(legacyDefaults, off, { set: { [plugin]: true } }).overrides).toEqual({});
  });

  it("插件归属按厂商算，不看分组：同名技能归在 claude 的插件组里，codex 的插件只算 codex 自己从插件拿到的项", () => {
    const items: CapabilityItem[] = [
      { key: "skill:slack:slack-api", kind: "skill", name: "slack:slack-api", description: null, groupId: "skill:plugin:claude:slack@claude-plugins-official", vendors: ["claude", "codex"], dir: "/c/slack-api", plugins: { claude: "slack@claude-plugins-official", codex: "slack@claude-plugins-official" } },
      { key: "mcp:slack", kind: "mcp", name: "slack", description: null, groupId: "mcp:plugin:codex:slack@claude-plugins-official", vendors: ["codex"], plugins: { codex: "slack@claude-plugins-official" } },
      { key: "mcp:codegraph", kind: "mcp", name: "codegraph", description: null, groupId: "mcp:global", vendors: ["claude", "codex"] },
    ];
    const policy = applyCapabilitiesPatch(defaultCapabilityPolicy("pm"), {
      set: {
        [pluginCapabilityKey("claude", "slack@claude-plugins-official")]: true,
        [pluginCapabilityKey("codex", "slack@claude-plugins-official")]: true,
        "mcp:slack": false,
      },
    });
    const codex = resolveSessionCapabilities(policy, makeInventory(items), "codex");
    expect(codex?.deny.plugins).toEqual([]);
    expect(codex?.deny.mcp).toEqual(["slack"]);
    expect(codex?.deny.pluginOf).toEqual({ skills: {}, mcp: { slack: "slack@claude-plugins-official" } });
    expect(resolveSessionCapabilities(policy, makeInventory(items), "claude")).toBeNull();
  });

  it("base === none（如 Router/catalog）且清单无可见项时返回 null，避免空对象遗漏；Router 开启插件后也能单独关子项", () => {
    const emptyInv = makeInventory([]);
    expect(resolveSessionCapabilities(defaultCapabilityPolicy("router"), emptyInv, "claude")).toBeNull();

    const items: CapabilityItem[] = [
      { key: "skill:sales:call-prep", kind: "skill", name: "sales:call-prep", description: null, groupId: "p-skill", vendors: ["claude"], dir: "/p/call-prep", plugins: { claude: "sales@synced" } },
      { key: "mcp:plugin:sales:crm", kind: "mcp", name: "plugin:sales:crm", description: null, groupId: "p-mcp", vendors: ["claude"], plugins: { claude: "sales@synced" } },
    ];
    const routerWithPlugin = applyCapabilitiesPatch(defaultCapabilityPolicy("router"), {
      set: { [pluginCapabilityKey("claude", "sales@synced")]: true, "mcp:plugin:sales:crm": false },
    });
    const resolved = resolveSessionCapabilities(routerWithPlugin, makeInventory(items), "claude");
    expect(resolved?.allow.skills).toEqual([{ name: "sales:call-prep", dir: "/p/call-prep" }]);
    expect(resolved?.deny.mcp).toEqual(["plugin:sales:crm"]);
  });

  it("allow.skills 是开着的技能及其目录", () => {
    const inv = makeInventory([
      { key: "skill:b", kind: "skill", name: "b", description: null, groupId: "g", vendors: ["pi"], dir: "/skills/b" },
      { key: "skill:a", kind: "skill", name: "a", description: null, groupId: "g", vendors: ["pi"], dir: "/skills/a" },
      { key: "skill:off", kind: "skill", name: "off", description: null, groupId: "g", vendors: ["pi"], dir: "/skills/off" },
    ]);
    const policy = applyCapabilitiesPatch(defaultCapabilityPolicy("pm"), { set: { "skill:off": false } });
    const caps = resolveSessionCapabilities(policy, inv, "pi");
    expect(caps?.allow.skills).toEqual([
      { name: "a", dir: "/skills/a" },
      { name: "b", dir: "/skills/b" },
    ]);
  });

  it("deny、allow 按名字排序，同样的输入结果逐字相同", () => {
    const itemsA: CapabilityItem[] = [
      { key: "skill:z-off", kind: "skill", name: "z-off", description: null, groupId: "g", vendors: ["claude"], dir: "/s/z" },
      { key: "skill:a-off", kind: "skill", name: "a-off", description: null, groupId: "g", vendors: ["claude"], dir: "/s/a" },
      { key: "skill:m-on", kind: "skill", name: "m-on", description: null, groupId: "g", vendors: ["claude"], dir: "/s/m" },
      { key: "skill:b-on", kind: "skill", name: "b-on", description: null, groupId: "g", vendors: ["claude"], dir: "/s/b" },
      { key: "mcp:z-mcp", kind: "mcp", name: "z-mcp", description: null, groupId: "m", vendors: ["claude"] },
      { key: "mcp:a-mcp", kind: "mcp", name: "a-mcp", description: null, groupId: "m", vendors: ["claude"] },
      { key: "mcp:keep-mcp", kind: "mcp", name: "keep-mcp", description: null, groupId: "m", vendors: ["claude"] },
      { key: "connector:claude:z-conn", kind: "connector", name: "Z", description: null, groupId: "c", vendors: ["claude"] },
      { key: "connector:claude:a-conn", kind: "connector", name: "A", description: null, groupId: "c", vendors: ["claude"] },
    ];
    const policy = applyCapabilitiesPatch(defaultCapabilityPolicy("pm"), {
      set: {
        "skill:z-off": false,
        "skill:a-off": false,
        "mcp:z-mcp": false,
        "mcp:a-mcp": false,
        "connector:claude:z-conn": false,
        "connector:claude:a-conn": false,
      },
    });
    const res1 = resolveSessionCapabilities(policy, makeInventory(itemsA), "claude");
    const res2 = resolveSessionCapabilities(policy, makeInventory([...itemsA].reverse()), "claude");
    expect(res1).toEqual({
      deny: {
        skills: ["a-off", "z-off"],
        mcp: ["a-mcp", "z-mcp"],
        connectors: ["a-conn", "z-conn"],
        plugins: [],
        pluginOf: { skills: {}, mcp: {} },
      },
      allow: {
        skills: [
          { name: "b-on", dir: "/s/b" },
          { name: "m-on", dir: "/s/m" },
        ],
        mcp: ["keep-mcp"],
      },
    });
    expect(JSON.stringify(res1)).toBe(JSON.stringify(res2));
  });

  it("shared-only 厂商（cursor/kimi）返回 null；部分 shared 厂商（agy 的 skill）只解析支持隔离的类别", () => {
    const inv = makeInventory([
      { key: "mcp:codegraph", kind: "mcp", name: "codegraph", description: null, groupId: "m", vendors: ["cursor", "kimi", "agy"] },
      { key: "skill:verify", kind: "skill", name: "verify", description: null, groupId: "s", vendors: ["cursor", "kimi", "agy"], dir: "/s/verify" },
    ]);
    const nonePolicy = defaultCapabilityPolicy("router");
    expect(resolveSessionCapabilities(nonePolicy, inv, "cursor")).toBeNull();
    expect(resolveSessionCapabilities(nonePolicy, inv, "kimi")).toBeNull();
    const agySkillOnlyOff = applyCapabilitiesPatch(defaultCapabilityPolicy("pm"), { set: { "skill:verify": false } });
    expect(resolveSessionCapabilities(agySkillOnlyOff, inv, "agy")).toBeNull();
    const agyCaps = resolveSessionCapabilities(nonePolicy, inv, "agy");
    expect(agyCaps?.deny.mcp).toEqual(["codegraph"]);
    expect(agyCaps?.deny.skills).toEqual([]);
  });
});

describe("capabilityKey", () => {
  it("连接器的键带厂商编号，技能和 MCP 不带", () => {
    expect(capabilityKey("skill", "aws-auth", "claude")).toBe("skill:aws-auth");
    expect(capabilityKey("mcp", "codegraph", "codex")).toBe("mcp:codegraph");
    expect(capabilityKey("connector", "connector_openai_chatgpt_pets", "codex")).toBe(
      "connector:codex:connector_openai_chatgpt_pets",
    );
    expect(() => capabilityKey("connector", "x")).toThrow();
  });
});

describe("总助与 Worker 三档", () => {
  it("总助默认三类全关，项目经理默认全开", () => {
    expect(defaultCapabilityPolicy("router")).toEqual({ base: { skill: "none", mcp: "none", connector: "none" }, overrides: {} });
    expect(defaultCapabilityPolicy("pm")).toEqual({ base: { skill: "all", mcp: "all", connector: "all" }, overrides: {} });
  });

  it("workerCapabilitiesOf：校验档位与点名，custom 去重排序", () => {
    expect(workerCapabilitiesOf(undefined, undefined)).toEqual({ mode: "inherit" });
    expect(workerCapabilitiesOf("none", undefined)).toEqual({ mode: "none" });
    expect(workerCapabilitiesOf("custom", ["mcp:b", "skill:a", "mcp:b"])).toEqual({ mode: "custom", allow: ["mcp:b", "skill:a"] });
    expect(workerCapabilitiesOf("custom", ["connector:claude:gmail"])).toEqual({ mode: "custom", allow: ["connector:claude:gmail"] });
    for (const [mode, allow] of [
      ["custom", undefined],
      ["custom", []],
      ["custom", ["nope"]],
      ["custom", [42]],
      ["none", ["mcp:x"]],
      [undefined, ["mcp:x"]],
      ["full", undefined],
      ["custom", Array.from({ length: 65 }, (_, i) => `mcp:m${i}`)],
    ] as const) {
      expect(workerCapabilitiesOf(mode, allow)).toHaveProperty("error");
    }
  });

  it("存取 JSON：继承不落行；读到坏行收窄成 none，绝不放宽", () => {
    expect(workerCapabilitiesJson({ mode: "inherit" })).toBeNull();
    const custom = { mode: "custom", allow: ["mcp:x"] } as const;
    expect(parseWorkerCapabilitiesJson(workerCapabilitiesJson(custom))).toEqual(custom);
    expect(parseWorkerCapabilitiesJson(null)).toEqual({ mode: "inherit" });
    for (const bad of ["{", "null", "{\"mode\":\"custom\"}", "{\"allow\":[\"mcp:x\"]}"]) {
      expect(parseWorkerCapabilitiesJson(bad).mode).not.toBe("inherit");
    }
  });

  it("workerCapabilityPolicy：inherit 原样返回项目策略，none 全关，custom 只开点名且项目里开着的", () => {
    const project = applyCapabilitiesPatch(defaultCapabilityPolicy("pm"), { set: { "mcp:off": false } });
    expect(workerCapabilityPolicy(project, { mode: "inherit" })).toBe(project);
    const none = workerCapabilityPolicy(project, { mode: "none" });
    expect(capabilityEnabled(none, "mcp:on")).toBe(false);
    expect(capabilityEnabled(none, "skill:any")).toBe(false);
    const custom = workerCapabilityPolicy(project, { mode: "custom", allow: ["mcp:off", "mcp:on"] });
    expect(capabilityEnabled(custom, "mcp:on")).toBe(true);
    expect(capabilityEnabled(custom, "mcp:off")).toBe(false);
    expect(capabilityEnabled(custom, "mcp:other")).toBe(false);
    expect(blockedWorkerCapabilities(project, { mode: "custom", allow: ["mcp:off", "mcp:on"] })).toEqual(["mcp:off"]);
    const routerLike = workerCapabilityPolicy(defaultCapabilityPolicy("router"), { mode: "custom", allow: ["mcp:on"] });
    expect(capabilityEnabled(routerLike, "mcp:on")).toBe(false);
  });
});
