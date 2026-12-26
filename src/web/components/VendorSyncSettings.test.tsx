import { useState } from "react";
import type { SettingsDialogSection } from "../workbench-nav.ts";
import { waitFor, render, screen, within } from "@testing-library/react";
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

const back = () => userEvent.click(screen.getByRole("button", { name: "Back" }));
describe("Desktop CLI config sync", () => {
  let api: FakeApi;

  beforeEach(() => {
    api = new FakeApi(makeSnapshot({}));
    api.vendorSyncPreview = () => ({ status: 200, body: samplePreview });
    api.install();
  });

  it("shows masked details, syncs selected items and invalidates the capabilities cache", async () => {
    const user = userEvent.setup();
    render(<TestSettingsDialog />);
    await user.click(screen.getByRole("button", { name: "Providers" }));
    expect(screen.queryByRole("region", { name: "Capabilities" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Scan…" })).toBeNull();

    await user.click(screen.getByRole("button", { name: "Capabilities" }));
    const capsBefore = api.callsTo("GET", /^\/api\/defaults\/capabilities$/).length;
    const trigger = await screen.findByRole("button", { name: /CLI config sync/ });
    await user.click(trigger);

    const drawer = await screen.findByRole("region", { name: "CLI config sync" });
    expect(drawer).toHaveClass("t-panel");
    const rescanBtn = within(drawer).getByRole("button", { name: "Refresh" });
    const closeBtn = within(drawer).getByRole("button", { name: "Close" });
    expect(rescanBtn).toBeVisible();
    expect(rescanBtn.compareDocumentPosition(closeBtn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    expect(await within(drawer).findByText("context7")).toBeVisible();
    expect(within(drawer).getByText("Add to Codex")).toBeVisible();
    expect(within(drawer).getByText("linear_sse")).toBeVisible();
    expect(within(drawer).getByText("Add to Antigravity")).toBeVisible();
    expect(within(drawer).getByText("code-review")).toBeVisible();
    expect(within(drawer).getByText("Add to Claude Code")).toBeVisible();
    expect(within(drawer).getByText("Connectors")).toBeVisible();
    await user.click(within(drawer).getByRole("button", { name: /slack/ }));
    expect(within(drawer).getByText(/Bound to provider cloud account/)).toBeVisible();
    await user.click(within(drawer).getByRole("button", { name: /slack/ }));
    expect(within(drawer).queryByText("stdio")).toBeNull();
    expect(within(drawer).queryByText("Global")).toBeNull();
    expect(within(drawer).queryByText("npx -y @upstash/context7-mcp")).toBeNull();
    expect(within(drawer).queryByText("/Users/dev/.agents/skills/code-review")).toBeNull();

    expect(drawer.textContent).not.toContain("·");
    expect(drawer.textContent).not.toContain("—");

    await user.click(within(drawer).getByRole("button", { name: /context7/ }));
    const detail = screen.getByRole("region", { name: "context7" });
    expect(detail).toHaveTextContent("stdio — npx -y @upstash/context7-mcp");
    expect(detail).toHaveTextContent("CONTEXT7_API_KEY=••••");
    expect(within(detail).getByText("Synced")).toBeVisible();
    expect(within(detail).getByText("Add")).toBeVisible();
    await back();
    expect(detail).not.toBeInTheDocument();
    const linearSwitch = screen.getByRole("switch", { name: "linear_sse" });
    expect(linearSwitch).toHaveAttribute("aria-checked", "true");
    await user.click(linearSwitch);
    expect(linearSwitch).toHaveAttribute("aria-checked", "false");
    expect(screen.getByRole("region", { name: "CLI config sync" })).toBeVisible();
    expect(screen.getByText("Not synced")).toBeVisible();
    expect(screen.queryByText("Will be removed on sync")).toBeNull();

    await user.click(screen.getByRole("button", { name: "Sync" }));

    const applyCalls = api.callsTo("POST", /\/api\/vendor-sync\/apply$/);
    expect(applyCalls).toHaveLength(1);
    expect(applyCalls[0]!.body).toEqual({
      selectedMcpKeys: ["context7"],
      removeMcpKeys: [],
      selectedSkillKeys: ["global:code-review"],
      removeSkillKeys: [],
    });
    await back();
    await waitFor(() => expect(api.callsTo("GET", /^\/api\/defaults\/capabilities$/).length).toBeGreaterThan(capsBefore));
  });

  it("shows an empty preview and preserves choices when sync fails", async () => {
    const user = userEvent.setup();
    api.vendorSyncPreview = () => ({
      status: 200,
      body: { scannedAt: 1_700_000_000_000, mcpServers: [], skills: [], nonSyncable: [], truncated: false },
    });
    const { unmount } = render(<SettingsDialogFixture open section="capabilities" onOpenChange={() => {}} notify={notify} />);

    await user.click(await screen.findByRole("button", { name: /CLI config sync/ }));
    const emptyDrawer = await screen.findByRole("region", { name: "CLI config sync" });
    expect(await within(emptyDrawer).findByText("Everything is in sync")).toBeVisible();
    expect(within(emptyDrawer).queryByRole("button", { name: "Sync" })).toBeNull();
    unmount();

    api.vendorSyncPreview = () => ({ status: 200, body: samplePreview });
    api.vendorSyncApply = () => ({ status: 500, body: { error: "磁盘空间不足，回滚完成", code: "internal" } });
    render(<SettingsDialogFixture open section="capabilities" onOpenChange={() => {}} notify={notify} />);

    await user.click(await screen.findByRole("button", { name: /CLI config sync/ }));
    const drawer = await screen.findByRole("region", { name: "CLI config sync" });
    const skillSwitch = await within(drawer).findByRole("switch", { name: "code-review" });
    await user.click(skillSwitch);
    expect(skillSwitch).toHaveAttribute("aria-checked", "false");
    expect(within(drawer).getByText("Not synced")).toBeVisible();

    await user.click(within(drawer).getByRole("button", { name: "Sync" }));
    expect(await within(drawer).findByRole("alert")).toHaveTextContent("磁盘空间不足，回滚完成");
    expect(skillSwitch).toHaveAttribute("aria-checked", "false");
  });

  it("shows the owning app and enables changes only after opt-in", async () => {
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

    render(<SettingsDialogFixture open section="capabilities" onOpenChange={() => {}} notify={notify} />);
    await user.click(await screen.findByRole("button", { name: /CLI config sync/ }));
    const drawer = await screen.findByRole("region", { name: "CLI config sync" });

    const sw = await within(drawer).findByRole("switch", { name: "node_repl" });
    expect(sw).toHaveAttribute("aria-checked", "false");
    const conclusion = within(drawer).getByText("Not synced (ChatGPT app)");
    expect(conclusion).toBeVisible();
    expect(conclusion).not.toHaveClass("text-danger");

    await user.click(within(drawer).getByRole("button", { name: /node_repl/ }));
    const detail = screen.getByRole("region", { name: "node_repl" });
    expect(detail).toHaveTextContent("Codex");
    expect(detail).toHaveTextContent("Runs from inside the ChatGPT app and may not work without it");
    expect(within(detail).getByText("Synced")).toBeVisible();
    expect(within(detail).queryByText("Add")).toBeNull();
    expect(within(detail).getByRole("group", { name: "Claude Code" })).toHaveTextContent("Not synced");
    await back();
    const enable = screen.getByRole("switch", { name: "node_repl" });
    await user.click(enable);
    expect(enable).toBeChecked();
    expect(screen.getByText("Add to Claude Code")).toBeVisible();
    await user.click(screen.getByRole("button", { name: /node_repl/ }));
    expect(screen.getByText("Add")).toBeVisible();
  });

  it("skips both kinds without suggesting removal or hiding existing providers", async () => {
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
    render(<SettingsDialogFixture open section="capabilities" onOpenChange={() => {}} notify={notify} />);
    await user.click(await screen.findByRole("button", { name: /CLI config sync/ }));
    const drawer = await screen.findByRole("region", { name: "CLI config sync" });

    expect(within(drawer).queryByRole("button", { name: "Cancel" })).toBeNull();
    expect(drawer.querySelector(".break-all")).toBeNull();

    for (const name of ["context7", "code-review"]) {
      const row = await screen.findByRole("group", { name });
      await user.click(within(row).getByRole("switch"));
      expect(within(row).getByText("Not synced")).toBeVisible();
      await user.click(within(row).getByRole("button"));
      const detail = screen.getByRole("region", { name });
      expect(within(detail).getByRole("group", { name: name === "context7" ? "Codex" : "Antigravity" })).toHaveTextContent("Not synced");
      if (name === "context7") {
        expect(within(detail).getByText("Synced")).toBeVisible();
        expect(within(detail).queryByText("Add")).toBeNull();
      } else {
        expect(within(detail).getByText("Linked")).toBeVisible();
        expect(within(detail).queryByText("Link")).toBeNull();
        expect(within(detail).getByText("Reads it directly")).toBeVisible();
        expect(within(detail).getByText("Private preserved")).toBeVisible();
      }
      await back();
    }
    await user.click(screen.getByRole("button", { name: "Sync" }));
    expect(api.callsTo("POST", /vendor-sync/)[0]?.body).toEqual({
      selectedMcpKeys: ["linear_sse"], selectedSkillKeys: [], removeMcpKeys: [], removeSkillKeys: [],
    });
    expect(api.callsTo("POST", /\/api\/vendor-sync\/apply$/)).toHaveLength(1);
  });

  it("shows full paths in details and offers Sync only for actual changes", async () => {
    const user = userEvent.setup();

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
    render(<SettingsDialogFixture open section="capabilities" onOpenChange={() => {}} notify={notify} />);
    await user.click(await screen.findByRole("button", { name: /CLI config sync/ }));
    const drawer = await screen.findByRole("region", { name: "CLI config sync" });

    await within(drawer).findByText("Everything is in sync");
    const sync = () => within(drawer).queryByRole("button", { name: "Sync" });
    expect(sync()).toBeNull();

    const datadogSwitch = within(drawer).getByRole("switch", { name: "enterprise-observability-datadog" });
    await user.click(datadogSwitch);
    expect(sync()).toBeNull();
    await user.click(datadogSwitch);
    expect(sync()).toBeNull();

    const hostBoundSwitch = within(drawer).getByRole("switch", { name: "node_repl" });
    await user.click(hostBoundSwitch);
    expect(sync()).toBeEnabled();
    await user.click(hostBoundSwitch);
    expect(sync()).toBeNull();

    await user.click(within(drawer).getByRole("button", { name: /enterprise-observability-datadog/ }));
    expect(screen.getByRole("region", { name: "enterprise-observability-datadog" })).toHaveTextContent("https://mcp.datadoghq.example.com/http/workspace/prod-us-east-1");
    await back();
    await user.click(screen.getByRole("button", { name: /shared-deploy-helper/ }));
    expect(screen.getByRole("region", { name: "shared-deploy-helper" })).toHaveTextContent("/tmp/bw-b-1eLWbB/home/.agents/skills/shared-deploy-helper");
  });
});
