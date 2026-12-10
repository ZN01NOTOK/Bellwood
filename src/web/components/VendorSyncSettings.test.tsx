import { useState } from "react";
import type { SettingsDialogSection } from "../workbench-nav.ts";
import { render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { VendorSyncPreviewResponse } from "../../shared/index.ts";
import type { NotifySettings } from "../notify.ts";
import { FakeApi, makeSnapshot } from "../test-utils.ts";
import { SettingsDialogFixture } from "./settings-dialog-fixture.tsx";

const notify: NotifySettings = { permission: "granted", enabled: false, setEnabled: vi.fn(async () => {}) };

const samplePreview: VendorSyncPreviewResponse = {
  scannedAt: 1_700_000_000_000,
  truncated: false,
  mcpServers: [
    {
      key: "context7",
      name: "context7",
      transport: "stdio",
      maskedTarget: "npx -y @upstash/context7-mcp",
      maskedAuth: ["CONTEXT7_API_KEY=••••"],
      usesMcpRemoteBridge: false,
      vendors: [
        { vendor: "claude", label: "Claude Code", status: "present" },
        { vendor: "codex", label: "Codex", status: "will_add" },
      ],
    },
    {
      key: "linear_sse",
      name: "linear_sse",
      transport: "sse",
      maskedTarget: "https://mcp.linear.app/sse",
      maskedAuth: [],
      usesMcpRemoteBridge: true,
      vendors: [
        { vendor: "cursor", label: "Cursor", status: "present" },
        { vendor: "agy", label: "Antigravity", status: "mcp_remote" },
      ],
    },
  ],
  skills: [
    {
      key: "global:code-review",
      name: "code-review",
      scope: "global",
      sourcePath: "/Users/dev/.agents/skills/code-review",
      vendors: [
        { vendor: "codex", label: "Codex", status: "native" },
        { vendor: "claude", label: "Claude Code", status: "will_link" },
      ],
    },
  ],
  nonSyncable: [
    {
      key: "claude:slack",
      name: "slack",
      vendor: "claude",
      vendorLabel: "Claude Code",
      kind: "cloud_connector",
      reason: "Bound to provider cloud account; OAuth credentials cannot be synced across providers",
    },
  ],
};

function TestSettingsDialog() {
  const [section, setSection] = useState<SettingsDialogSection>("general");
  return <SettingsDialogFixture open onOpenChange={() => {}} notify={notify} section={section} onSectionChange={setSection} />;
}

describe("设置弹窗：Vendor sync 扫描预览、取消勾选移除与执行同步", () => {
  let api: FakeApi;

  beforeEach(() => {
    api = new FakeApi(makeSnapshot({}));
    api.vendorSyncPreview = () => ({ status: 200, body: samplePreview });
    api.install();
  });

  it("点 Scan… 展示干净双行结论（无灰说明字、无徽章墙、无 ·），Rescan 在右栏 Done 旁，点击展开技术细节，取消勾选后确认同步", async () => {
    const user = userEvent.setup();
    render(<TestSettingsDialog />);
    expect(screen.queryByRole("button", { name: "Scan…" })).toBeNull();
    await user.click(screen.getByRole("tab", { name: "Providers" }));

    const capabilitiesGroup = screen.getByRole("region", { name: "Capabilities" });
    expect(capabilitiesGroup.textContent).not.toContain("Merge MCP servers and skills across installed providers");

    const scanBtn = within(capabilitiesGroup).getByRole("button", { name: "Scan…" });
    await user.click(scanBtn);

    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    const detail = await screen.findByRole("region", { name: "Vendor sync" });

    expect(within(capabilitiesGroup).queryByRole("button", { name: "Rescan" })).toBeNull();
    const rescanBtn = within(detail).getByRole("button", { name: "Rescan" });
    const doneBtn = within(detail).getByRole("button", { name: "Done" });
    expect(rescanBtn).toBeVisible();
    expect(rescanBtn.compareDocumentPosition(doneBtn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    expect(within(detail).getByText("context7")).toBeVisible();
    expect(within(detail).getByText("Add to Codex")).toBeVisible();
    expect(within(detail).getByText("linear_sse")).toBeVisible();
    expect(within(detail).getByText("Add to Antigravity")).toBeVisible();
    expect(within(detail).getByText("code-review")).toBeVisible();
    expect(within(detail).getByText("Add to Claude Code")).toBeVisible();
    expect(within(detail).getByRole("region", { name: "Connectors" })).toBeVisible();
    expect(within(detail).getByText("slack")).toBeVisible();
    expect(
      within(detail).getByText("Bound to provider cloud account; OAuth credentials cannot be synced across providers"),
    ).toBeVisible();
    expect(within(detail).queryByText("stdio")).toBeNull();
    expect(within(detail).queryByText("Global")).toBeNull();
    expect(within(detail).queryByText("npx -y @upstash/context7-mcp")).toBeNull();
    expect(within(detail).queryByText("/Users/dev/.agents/skills/code-review")).toBeNull();

    expect(detail.textContent).not.toContain("·");
    expect(detail.textContent).not.toContain("—");

    const ctxExpand = within(detail).getByRole("button", { name: /context7/ });
    expect(ctxExpand).toHaveAttribute("aria-expanded", "false");
    await user.click(ctxExpand);
    expect(ctxExpand).toHaveAttribute("aria-expanded", "true");
    expect(within(detail).getByText("stdio")).toBeVisible();
    expect(within(detail).getByText("npx -y @upstash/context7-mcp")).toBeVisible();
    expect(within(detail).getByText("CONTEXT7_API_KEY=••••")).toBeVisible();
    expect(within(detail).getByText("Synced")).toBeVisible();
    expect(within(detail).getByText("Add")).toBeVisible();
    await user.click(ctxExpand);
    expect(ctxExpand).toHaveAttribute("aria-expanded", "false");
    expect(within(detail).queryByText("npx -y @upstash/context7-mcp")).toBeNull();

    const linearSwitch = within(detail).getByRole("switch", { name: "linear_sse" });
    expect(linearSwitch).toHaveAttribute("aria-checked", "true");
    await user.click(linearSwitch);
    expect(linearSwitch).toHaveAttribute("aria-checked", "false");
    expect(within(detail).getByRole("button", { name: /linear_sse/ })).toHaveAttribute("aria-expanded", "false");
    const removalLine = within(detail).getByText("Remove from Cursor");
    expect(removalLine).toBeVisible();
    expect(removalLine).toHaveClass("text-danger");
    expect(within(detail).queryByText("Will be removed on sync")).toBeNull();

    await user.click(within(detail).getByRole("button", { name: "Sync" }));
    const confirmBtn = within(detail).getByRole("button", { name: "Remove & sync" });
    expect(confirmBtn.className.split(/\s+/)).toEqual(expect.arrayContaining(["bg-danger-soft", "text-danger", "border-danger-line"]));
    expect(confirmBtn.className.split(/\s+/)).not.toContain("bg-danger");
    await user.click(confirmBtn);

    const applyCalls = api.callsTo("POST", /\/api\/vendor-sync\/apply$/);
    expect(applyCalls).toHaveLength(1);
    expect(applyCalls[0]!.body).toEqual({
      selectedMcpKeys: ["context7"],
      removeMcpKeys: ["linear_sse"],
      selectedSkillKeys: ["global:code-review"],
      removeSkillKeys: [],
    });
  });

  it("空扫描结果展示空状态说明且 Sync 主按钮禁用；后台提交失败时保留勾选状态并在底部提示错误", async () => {
    const user = userEvent.setup();
    api.vendorSyncPreview = () => ({
      status: 200,
      body: { scannedAt: 1_700_000_000_000, mcpServers: [], skills: [], nonSyncable: [], truncated: false },
    });
    const { unmount } = render(<SettingsDialogFixture open section="providers" onOpenChange={() => {}} notify={notify} />);

    await user.click(screen.getByRole("button", { name: "Scan…" }));
    const emptyDetail = await screen.findByRole("region", { name: "Vendor sync" });
    expect(within(emptyDetail).getByText("No MCP servers, skills, or connectors found")).toBeVisible();
    expect(within(emptyDetail).getByRole("button", { name: "Sync" })).toBeDisabled();
    unmount();

    api.vendorSyncPreview = () => ({ status: 200, body: samplePreview });
    api.vendorSyncApply = () => ({ status: 500, body: { error: "磁盘空间不足，回滚完成", code: "internal" } });
    render(<SettingsDialogFixture open section="providers" onOpenChange={() => {}} notify={notify} />);

    await user.click(screen.getByRole("button", { name: "Scan…" }));
    const detail = await screen.findByRole("region", { name: "Vendor sync" });
    const skillSwitch = within(detail).getByRole("switch", { name: "code-review" });
    await user.click(skillSwitch);
    expect(skillSwitch).toHaveAttribute("aria-checked", "false");
    expect(within(detail).getByText("Not synced")).toBeVisible();

    await user.click(within(detail).getByRole("button", { name: "Sync" }));
    expect(await within(detail).findByRole("alert")).toHaveTextContent("磁盘空间不足，回滚完成");
    expect(skillSwitch).toHaveAttribute("aria-checked", "false");
  });

  it("别家应用自带的 MCP 默认关着展示柔和结论，展开可见来源原因与已持有状态，手动打开后更新为 Add 结论", async () => {
    const user = userEvent.setup();
    api.vendorSyncPreview = () => ({
      status: 200,
      body: {
        scannedAt: 1_700_000_000_000,
        truncated: false,
        hostBoundConfirmSupported: true,
        mcpServers: [
          {
            key: "node_repl",
            name: "node_repl",
            transport: "stdio",
            maskedTarget: "/Applications/ChatGPT.app/Contents/Resources/cua_node/bin/node_repl",
            maskedAuth: [],
            usesMcpRemoteBridge: false,
            hostBound: {
              app: "ChatGPT",
              sources: [{ vendor: "codex", label: "Codex" }],
              reason: "Runs from inside the ChatGPT app and may not work without it",
            },
            vendors: [
              { vendor: "claude", label: "Claude Code", status: "will_add" },
              { vendor: "codex", label: "Codex", status: "present" },
            ],
          },
        ],
        skills: [],
        nonSyncable: [],
      },
    });

    render(<SettingsDialogFixture open section="providers" onOpenChange={() => {}} notify={notify} />);
    await user.click(screen.getByRole("button", { name: "Scan…" }));
    const detail = await screen.findByRole("region", { name: "Vendor sync" });

    const sw = within(detail).getByRole("switch", { name: "node_repl" });
    expect(sw).toHaveAttribute("aria-checked", "false");
    const conclusion = within(detail).getByText("Not synced (ChatGPT app)");
    expect(conclusion).toBeVisible();
    expect(conclusion).not.toHaveClass("text-danger");

    await user.click(within(detail).getByRole("button", { name: /node_repl/ }));
    expect(within(detail).getByText("From Codex, ChatGPT app")).toBeVisible();
    expect(within(detail).getByText("Runs from inside the ChatGPT app and may not work without it")).toBeVisible();
    expect(within(detail).getByText("Synced")).toBeVisible();
    expect(within(detail).queryByText("Add")).toBeNull();

    await user.click(sw);
    expect(sw).toHaveAttribute("aria-checked", "true");
    expect(within(detail).getByText("Add to Claude Code")).toBeVisible();
    expect(within(detail).getByText("Add")).toBeVisible();
  });

  it("P1-2: toggling off updates conclusion and expanded breakdown to Remove/skip, requires inline Remove & sync confirmation, omits redundant Cancel, and avoids break-all", async () => {
    const user = userEvent.setup();
    api.vendorSyncPreview = () => ({
      status: 200,
      body: {
        ...samplePreview,
        skills: [
          {
            key: "global:code-review",
            name: "code-review",
            scope: "global",
            sourcePath: "/Users/dev/.agents/skills/code-review",
            vendors: [
              { vendor: "claude", label: "Claude Code", status: "symlink" },
              { vendor: "agy", label: "Antigravity", status: "will_link" },
              { vendor: "codex", label: "Codex", status: "native" },
              { vendor: "cursor", label: "Cursor", status: "conflict" },
            ],
          },
        ],
      },
    });
    render(<SettingsDialogFixture open section="providers" onOpenChange={() => {}} notify={notify} />);
    await user.click(screen.getByRole("button", { name: "Scan…" }));
    const detail = await screen.findByRole("region", { name: "Vendor sync" });

    expect(within(detail).queryByRole("button", { name: "Cancel" })).toBeNull();
    expect(detail.querySelector(".break-all")).toBeNull();

    const mcpGroup = within(detail).getByRole("region", { name: "MCP servers" });
    const ctxRow = within(mcpGroup).getByRole("switch", { name: "context7" }).closest("[data-slot='settings-row']") as HTMLElement;
    await user.click(within(ctxRow).getByRole("switch", { name: "context7" }));
    expect(within(ctxRow).getByText("Remove from Claude Code")).toHaveClass("text-danger");
    await user.click(within(ctxRow).getByRole("button", { name: /context7/ }));
    expect(within(ctxRow).getByText("Remove")).toBeVisible();
    expect(within(ctxRow).queryByText("Synced")).toBeNull();
    expect(within(ctxRow).queryByText("Add")).toBeNull();

    const skillGroup = within(detail).getByRole("region", { name: "Skills" });
    const skillRow = within(skillGroup).getByRole("switch", { name: "code-review" }).closest("[data-slot='settings-row']") as HTMLElement;
    await user.click(within(skillRow).getByRole("switch", { name: "code-review" }));
    expect(within(skillRow).getByText("Remove from Claude Code")).toHaveClass("text-danger");
    await user.click(within(skillRow).getByRole("button", { name: /code-review/ }));
    expect(within(skillRow).getByText("Remove")).toBeVisible();
    expect(within(skillRow).queryByText("Linked")).toBeNull();
    expect(within(skillRow).queryByText("Link")).toBeNull();
    expect(within(skillRow).getByText("Native")).toBeVisible();
    expect(within(skillRow).getByText("Private preserved")).toBeVisible();

    await user.click(within(detail).getByRole("button", { name: "Sync" }));
    expect(api.callsTo("POST", /\/api\/vendor-sync\/apply$/)).toHaveLength(0);
    const confirmBtn = within(detail).getByRole("button", { name: "Remove & sync" });
    const cancelBtn = within(detail).getByRole("button", { name: "Cancel" });
    expect(cancelBtn.compareDocumentPosition(confirmBtn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(cancelBtn.className.split(/\s+/)).not.toContain("btn-raised");
    expect(confirmBtn.className.split(/\s+/)).toEqual(expect.arrayContaining(["bg-danger-soft", "text-danger", "border-danger-line"]));

    await user.click(cancelBtn);
    expect(within(detail).queryByRole("button", { name: "Remove & sync" })).toBeNull();
    expect(api.callsTo("POST", /\/api\/vendor-sync\/apply$/)).toHaveLength(0);

    await user.click(within(detail).getByRole("button", { name: "Sync" }));
    await user.click(within(detail).getByRole("button", { name: "Remove & sync" }));
    expect(api.callsTo("POST", /\/api\/vendor-sync\/apply$/)).toHaveLength(1);
  });

  it("blind-r2: wraps long URL/stdio/skill targets inside card bounds, disables Sync when all synced, aligns expanded highlight full-width, and scrolls into view", async () => {
    const user = userEvent.setup();
    const scrollSpy = vi.fn();
    Element.prototype.scrollIntoView = scrollSpy;
    api.vendorSyncPreview = () => ({
      status: 200,
      body: {
        scannedAt: 1_700_000_000_000,
        truncated: false,
        hostBoundConfirmSupported: true,
        mcpServers: [
          {
            key: "datadog",
            name: "enterprise-observability-datadog",
            transport: "http",
            maskedTarget: "https://mcp.datadoghq.example.com/http/workspace/prod-us-east-1",
            maskedAuth: ["DD-API-KEY=••••"],
            usesMcpRemoteBridge: false,
            vendors: [
              { vendor: "claude", label: "Claude Code", status: "present" },
              { vendor: "codex", label: "Codex", status: "kept" },
            ],
          },
          {
            key: "node_repl",
            name: "node_repl",
            transport: "stdio",
            maskedTarget: "/Applications/ChatGPT.app/Contents/Resources/cua_node/bin/node_repl",
            maskedAuth: [],
            usesMcpRemoteBridge: false,
            hostBound: {
              app: "ChatGPT",
              sources: [{ vendor: "codex", label: "Codex" }],
              reason: "Runs from inside the ChatGPT app and may not work without it",
            },
            vendors: [
              { vendor: "claude", label: "Claude Code", status: "will_add" },
              { vendor: "codex", label: "Codex", status: "present" },
            ],
          },
        ],
        skills: [
          {
            key: "global:shared-deploy-helper",
            name: "shared-deploy-helper",
            scope: "global",
            sourcePath: "/tmp/bw-b-1eLWbB/home/.agents/skills/shared-deploy-helper",
            vendors: [
              { vendor: "claude", label: "Claude Code", status: "symlink" },
              { vendor: "codex", label: "Codex", status: "native" },
            ],
          },
        ],
        nonSyncable: [],
      },
    });
    render(<SettingsDialogFixture open section="providers" onOpenChange={() => {}} notify={notify} />);
    await user.click(screen.getByRole("button", { name: "Scan…" }));
    const detail = await screen.findByRole("region", { name: "Vendor sync" });

    const syncBtn = within(detail).getByRole("button", { name: "Sync" });
    expect(syncBtn).toBeDisabled();

    const datadogSwitch = within(detail).getByRole("switch", { name: "enterprise-observability-datadog" });
    await user.click(datadogSwitch);
    expect(syncBtn).toBeEnabled();
    await user.click(datadogSwitch);
    expect(syncBtn).toBeDisabled();

    const hostBoundSwitch = within(detail).getByRole("switch", { name: "node_repl" });
    await user.click(hostBoundSwitch);
    expect(syncBtn).toBeEnabled();
    await user.click(hostBoundSwitch);
    expect(syncBtn).toBeDisabled();

    const datadogRow = datadogSwitch.closest("[data-slot='settings-row']") as HTMLElement;
    const datadogTrigger = within(datadogRow).getByRole("button", { name: /enterprise-observability-datadog/ });
    scrollSpy.mockClear();
    await user.click(datadogTrigger);
    expect(scrollSpy).toHaveBeenCalledTimes(1);
    expect(scrollSpy).toHaveBeenCalledWith(expect.objectContaining({ block: "nearest" }));

    const rowHead = datadogRow.firstElementChild as HTMLElement;
    expect(rowHead).toHaveAttribute("data-expanded", "true");
    expect(rowHead).toContainElement(datadogTrigger);
    expect(rowHead).toContainElement(datadogSwitch);
    expect(rowHead.className.split(/\s+/)).toContain("-mx-2");

    const detailCard = document.getElementById(datadogTrigger.getAttribute("aria-controls") ?? "") as HTMLElement;
    expect(detailCard).not.toBeNull();
    expect(detailCard.className.split(/\s+/)).toEqual(expect.arrayContaining(["-mx-2", "min-w-0"]));

    const urlSpan = within(detailCard).getByText("https://mcp.datadoghq.example.com/http/workspace/prod-us-east-1");
    expect(urlSpan.className.split(/\s+/)).toEqual(expect.arrayContaining(["min-w-0", "max-w-full", "[overflow-wrap:anywhere]"]));
    expect(urlSpan.className.split(/\s+/)).not.toContain("break-words");
    expect(urlSpan.className.split(/\s+/)).not.toContain("break-all");

    const skillTrigger = within(detail).getByRole("button", { name: /shared-deploy-helper/ });
    await user.click(skillTrigger);
    const skillPath = within(detail).getByText("/tmp/bw-b-1eLWbB/home/.agents/skills/shared-deploy-helper");
    expect(skillPath.className.split(/\s+/)).toEqual(expect.arrayContaining(["min-w-0", "max-w-full", "[overflow-wrap:anywhere]"]));
    expect(skillPath.className.split(/\s+/)).not.toContain("break-words");

    scrollSpy.mockClear();
    await user.click(datadogTrigger);
    expect(rowHead).not.toHaveAttribute("data-expanded");
    expect(scrollSpy).not.toHaveBeenCalled();
  });
});
