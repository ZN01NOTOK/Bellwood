import { BusyIcon } from "../../ui/status-glyphs.tsx";
import { useMemo, useState } from "react";
import type { BrowserSessionInfo } from "../../../shared/index.ts";
import { describeUserAgent, userAgentDevice } from "../../browser-sessions.ts";
import { PlatformIcon } from "../../components/DeviceBadges.tsx";
import { RowError, SettingsGroup } from "../../components/SettingsList.tsx";
import { TimeAgo } from "../../components/TimeAgo.tsx";
import { useBrowserSessions } from "../../settings-model.ts";
import { ConfirmBody, SettingsDrawer, useDrawerTarget } from "./SettingsDrawer.tsx";
import { SettingsNavRow } from "./SettingsNavRow.tsx";

function KindIcon({ userAgent }: { userAgent: string }) {
  return <PlatformIcon platform={userAgentDevice(userAgent)} size="inherit" />;
}

const byRecency = (a: BrowserSessionInfo, b: BrowserSessionInfo) => Number(b.current) - Number(a.current) || b.lastSeenAt - a.lastSeenAt;

export function BrowsersPage({ onSignedOut }: { onSignedOut?: () => void }) {
  const { sessions, loadError, rowErrors, allError, busy, signOutAsync, signOutAllAsync } = useBrowserSessions(
    onSignedOut !== undefined ? { onSignedOut } : {},
  );
  const confirm = useDrawerTarget<BrowserSessionInfo>();
  const [allOpen, setAllOpen] = useState(false);
  const active = useMemo(() => sessions?.toSorted(byRecency) ?? [], [sessions]);
  const target = confirm.target;
  const targetName = target === null ? "" : describeUserAgent(target.userAgent);

  return (
    <>
      <SettingsGroup label="Signed-in browsers">
        {sessions === null && loadError === null && (
          <div className="flex min-h-11 items-center justify-center">
            <BusyIcon className="size-5 text-muted-foreground" aria-label="Loading" />
          </div>
        )}
        {loadError !== null && (
          <RowError error={loadError} />
        )}
        {active.map((session) => (
          <SettingsNavRow
            key={session.id}
            icon={<KindIcon userAgent={session.userAgent} />}
            label={describeUserAgent(session.userAgent)}
            detail={
              <span className="flex flex-wrap items-center gap-x-3">
                {session.current && <span>This browser</span>}
                <span><TimeAgo at={session.lastSeenAt} /></span>
              </span>
            }
            onClick={() => confirm.show(session)}
          />
        ))}
      </SettingsGroup>
      <SettingsGroup label="Sign out all browsers">
        <SettingsNavRow danger label="Sign out all browsers…" onClick={() => setAllOpen(true)} />
      </SettingsGroup>

      <SettingsDrawer open={confirm.open} onOpenChange={confirm.onOpenChange} title={target?.current ? "Sign out this browser" : `Sign out ${targetName}`}>
        {target !== null && (
          <ConfirmBody
            description={target.current ? "You'll need a new sign-in link to get back in on this device" : `${targetName} will need a new sign-in link to get back in`}
            confirmLabel={target.current ? "Sign out this browser" : "Sign out"}
            busy={busy === `exit:${target.id}`}
            error={rowErrors[target.id]}
            onConfirm={() => void signOutAsync(target).then(confirm.close, () => {})}
            onCancel={confirm.close}
          />
        )}
      </SettingsDrawer>
      <SettingsDrawer open={allOpen} onOpenChange={setAllOpen} title="Sign out all browsers">
        <ConfirmBody
          description="Changes the master key and signs out every browser, including this one"
          confirmLabel="Sign out all browsers"
          busy={busy === "all"}
          error={allError}
          onConfirm={() => void signOutAllAsync().catch(() => {})}
          onCancel={() => setAllOpen(false)}
        />
      </SettingsDrawer>
    </>
  );
}
