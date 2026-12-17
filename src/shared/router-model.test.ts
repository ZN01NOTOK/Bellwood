// 网页顶栏预览用的两个导出（resolveRouterModel 本身的用例在 src/daemon/router/model-resolver.test.ts）。
import { describe, expect, it } from "vitest";
import { VENDOR_LIST } from "../vendors/registry.ts";
import {
  resolveExplicitRouterChoice,
  resolveRouterEffortForModel,
  resolveRouterModel,
  resolveRouterModelPreview,
  resolveVendorRouterPreset,
} from "./router-model.ts";
import { bundledModelCatalog, vendorSpec, type AgentVendor, type ModelCatalog, type VendorAvailability } from "./vendors.ts";

function catalogsWith(availability: (vendor: AgentVendor) => VendorAvailability, source: ModelCatalog["source"] = "vendor"): ModelCatalog[] {
  return VENDOR_LIST.map((spec) => ({ ...bundledModelCatalog(spec.id), source, availability: availability(spec.id) }));
}

describe("resolveVendorRouterPreset（某家厂商的总助快模型预设）", () => {
  it("每家都命中自己声明的 routerDefault；不传名单时按打包名单算", () => {
    for (const spec of VENDOR_LIST) {
      expect(resolveVendorRouterPreset(spec.id)).toEqual({ ...spec.models.routerDefault, source: "preset" });
    }
  });

  it("厂商实时名单里没有预设模型时，退到名单的默认模型和它的最低档位", () => {
    const spec = VENDOR_LIST[0]!;
    const fallback = spec.models.bundled.find((m) => m.id !== spec.models.routerDefault.model)!;
    const catalog: ModelCatalog = {
      ...bundledModelCatalog(spec.id),
      source: "vendor",
      models: [{ id: fallback.id, label: fallback.label, description: null, efforts: null }],
      defaultModelId: fallback.id,
    };
    const preset = resolveVendorRouterPreset(spec.id, catalog);
    expect(preset).toMatchObject({ model: fallback.id, source: "catalog_fallback" });
    expect(preset.effort).toBe(catalog.efforts[0] ?? vendorSpec(spec.id).models.efforts[0]);
  });
});

describe("resolveRouterModelPreview（网页预览：服务端状态还没回来时不显示成“全不可用”）", () => {
  const first = VENDOR_LIST[0]!;
  const second = VENDOR_LIST[1]!;

  it("previews Auto on the first vendor preset while every bundled catalog is still probing", () => {
    const catalogs = catalogsWith(() => "unknown", "bundled").map((c) => ({ ...c, probing: true }));
    expect(resolveRouterModel(null, catalogs).ok).toBe(false);
    expect(resolveRouterModelPreview(null, catalogs)).toMatchObject({
      ok: true,
      vendor: first.id,
      model: first.models.routerDefault.model,
    });
  });

  it("服务端状态回来后和守护进程的判定完全一致：跳过没登录的，指定的那家不可用时回退并带上原因", () => {
    const catalogs = catalogsWith((vendor) => (vendor === first.id ? "signed_out" : vendor === second.id ? "available" : "not_installed"));
    expect(resolveRouterModelPreview(null, catalogs)).toEqual(resolveRouterModel(null, catalogs));
    expect(resolveRouterModelPreview(null, catalogs)).toMatchObject({ ok: true, vendor: second.id });
    const preferred = { vendor: first.id, model: null, effort: null };
    expect(resolveRouterModelPreview(preferred, catalogs)).toEqual(resolveRouterModel(preferred, catalogs));
    expect(resolveRouterModelPreview(preferred, catalogs)).toMatchObject({
      ok: true,
      vendor: second.id,
      fallbackFromPreferred: { vendor: first.id, availability: "signed_out" },
    });
  });

  it("previews Auto on a vendor whose probe is still pending and skips unusable vendors", () => {
    const catalogs = catalogsWith((vendor) => (vendor === first.id ? "signed_out" : vendor === second.id ? "unknown" : "not_installed")).map(
      (c) => (c.vendor === second.id ? { ...c, probing: true } : c),
    );
    expect(resolveRouterModelPreview(null, catalogs)).toMatchObject({ ok: true, vendor: second.id });
  });

  it("matches the runtime for Auto once the only selectable vendor has settled as unknown", () => {
    const catalogs = catalogsWith((vendor) => (vendor === first.id ? "signed_out" : vendor === second.id ? "unknown" : "not_installed"));
    expect(resolveRouterModel(null, catalogs)).toMatchObject({ ok: false, code: "needs_sign_in", preferredVendor: null });
    expect(resolveRouterModelPreview(null, catalogs)).toEqual(resolveRouterModel(null, catalogs));
  });

  it("never reports an Auto fallback the runtime cannot make for a signed-out saved vendor, and still honors an explicit unknown vendor", () => {
    const saved = { vendor: first.id, model: first.models.routerDefault.model, effort: first.models.routerDefault.effort };
    const explicitUnknown = { vendor: second.id, model: second.models.routerDefault.model, effort: second.models.routerDefault.effort };
    const settled = catalogsWith((vendor) => (vendor === first.id ? "signed_out" : vendor === second.id ? "unknown" : "not_installed"));
    const pending = settled.map((c) => (c.vendor === second.id ? { ...c, probing: true } : c));

    for (const catalogs of [settled, pending]) {
      expect(resolveRouterModel(saved, catalogs)).toMatchObject({
        ok: false,
        preferredVendor: { vendor: first.id, availability: "signed_out" },
      });
      expect(resolveRouterModelPreview(saved, catalogs)).toEqual(resolveRouterModel(saved, catalogs));
      expect(resolveRouterModelPreview(explicitUnknown, catalogs)).toEqual({
        ok: true,
        vendor: second.id,
        model: second.models.routerDefault.model,
        effort: second.models.routerDefault.effort,
        source: "explicit",
      });
      expect(resolveRouterModel(explicitUnknown, catalogs)).toEqual(resolveRouterModelPreview(explicitUnknown, catalogs));
    }
  });

  it("一家 available + 一家 unknown 时：Auto 仍挑 available，显式选中 unknown 厂商时预览与服务端均命中该 unknown 厂商", () => {
    const catalogs = catalogsWith((vendor) => (vendor === first.id ? "available" : vendor === second.id ? "unknown" : "not_installed"));
    expect(resolveRouterModel(null, catalogs)).toMatchObject({ ok: true, vendor: first.id, source: "preset" });
    expect(resolveRouterModelPreview(null, catalogs)).toEqual(resolveRouterModel(null, catalogs));

    const explicitUnknown = {
      vendor: second.id,
      model: second.models.routerDefault.model,
      effort: second.models.routerDefault.effort,
    };
    expect(resolveRouterModel(explicitUnknown, catalogs)).toEqual({
      ok: true,
      vendor: second.id,
      model: second.models.routerDefault.model,
      effort: second.models.routerDefault.effort,
      source: "explicit",
    });
    expect(resolveRouterModelPreview(explicitUnknown, catalogs)).toEqual(resolveRouterModel(explicitUnknown, catalogs));
  });

  it("全部没装或没登录：预览也是不可用", () => {
    const catalogs = catalogsWith((vendor) => (vendor === first.id ? "signed_out" : "not_installed"));
    expect(resolveRouterModelPreview(null, catalogs)).toMatchObject({ ok: false, code: "needs_sign_in" });
  });
});

describe("resolveExplicitRouterChoice 与 resolveRouterEffortForModel（网页与飞书共用的总助选型纯函数）", () => {
  it("未指定模型时取该厂商快模型预设，已指定模型时拆分并校验档位", () => {
    expect(resolveExplicitRouterChoice("codex", { vendor: "codex", model: null, effort: null })).toEqual({
      model: "gpt-6-luna",
      effort: "low",
    });
    expect(resolveExplicitRouterChoice("agy", { vendor: "agy", model: "gemini-4-argon-high", effort: null })).toEqual({
      model: "gemini-4-argon",
      effort: "high",
    });
  });

  it("换模型时保留兼容档位、不兼容回退首档、切回预设模型恢复预设档位、无档位模型清空为 null", () => {
    expect(resolveRouterEffortForModel("codex", "gpt-6.1-sol", "high")).toBe("high");
    expect(resolveRouterEffortForModel("codex", "gpt-5.6-luna", "ultra")).toBe("low");
    expect(resolveRouterEffortForModel("claude", vendorSpec("claude").models.routerDefault.model, null)).toBe(
      vendorSpec("claude").models.routerDefault.effort,
    );
    const emptyEffortCatalog: ModelCatalog = {
      ...bundledModelCatalog("cursor"),
      efforts: [],
      models: [{ id: "auto", label: "Auto", description: null, efforts: [] }],
    };
    expect(resolveRouterEffortForModel("cursor", "auto", "high", emptyEffortCatalog)).toBeNull();
  });
});
