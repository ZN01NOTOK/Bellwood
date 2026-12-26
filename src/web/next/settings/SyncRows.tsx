import { useState } from "react";
import { TargetSettingsRow } from "../../components/SettingsList.tsx";
import { GroupTitle } from "../../ui/row.tsx";
import { Strip } from "../../ui/strip.tsx";
import { TargetSwitch } from "../../ui/switch.tsx";
import type { VendorSyncModel } from "../../vendor-sync-model.ts";
import { mcpSyncConclusion, skillSyncConclusion } from "../../vendor-sync-view.ts";

export function SyncRows({ vendor, locked, select }: { vendor: VendorSyncModel; locked: boolean; select: (key: string) => void }) {
  const { preview, checkedMcp, checkedSkills, toggleMcp, toggleSkill } = vendor;
  const [connector, setConnector] = useState<string | null>(null);
  if (!preview) return null;
  return (
    <>
      {preview.truncated && <Strip place="settings">Only part of the configuration could be shown.</Strip>}
      {preview.mcpServers.length > 0 && (
        <div>
          <GroupTitle name="MCP servers" />
          {preview.mcpServers.map(item => {
            const checked = checkedMcp.has(item.key);
            const { text } = mcpSyncConclusion(item, checked);
            return <TargetSettingsRow key={item.key} label={item.name} value={text === "All synced" ? undefined : text}
              onOpen={() => select("mcp:" + item.key)}
              control={<TargetSwitch aria-label={item.name} checked={checked} disabled={locked} onCheckedChange={on => toggleMcp(item.key, on)} />} />;
          })}
        </div>
      )}
      {preview.skills.length > 0 && (
        <div>
          <GroupTitle name="Skills" />
          {preview.skills.map(item => {
            const checked = checkedSkills.has(item.key);
            const { text } = skillSyncConclusion(item, checked);
            return <TargetSettingsRow key={item.key} label={item.name} value={text === "All synced" ? undefined : text}
              onOpen={() => select("skill:" + item.key)}
              control={<TargetSwitch aria-label={item.name} checked={checked} disabled={locked} onCheckedChange={on => toggleSkill(item.key, on)} />} />;
          })}
        </div>
      )}
      {preview.nonSyncable.length > 0 && (
        <div>
          <GroupTitle name="Connectors" />
          {preview.nonSyncable.map(item => (
            <div key={item.key}>
              <TargetSettingsRow label={item.name} value="Can’t be synced" expanded={connector === item.key} onOpen={() => setConnector(connector === item.key ? null : item.key)} />
              {connector === item.key && <Strip place="settings" news>{item.vendorLabel} — {item.reason}</Strip>}
            </div>
          ))}
        </div>
      )}
    </>
  );
}
