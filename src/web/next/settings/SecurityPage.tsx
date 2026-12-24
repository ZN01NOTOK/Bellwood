import { describeUserAgent, formatCountdown } from "../../browser-sessions.ts";
import { QrImage } from "../../components/QrCode.tsx";
import { TargetSettingsRow } from "../../components/SettingsList.tsx";
import { errorLine, formatAgo } from "../../format.ts";
import { useBrowserSessions, useSignInLink } from "../../settings-model.ts";
import { TargetButton, TargetIconButton } from "../../ui/button.tsx";
import { LoadFailed } from "../../ui/empty.tsx";
import { Loader } from "../../ui/loader.tsx";
import { Menu, MenuItem } from "../../ui/menu.tsx";
import { TargetPanel } from "../../ui/panel.tsx";
import { GroupTitle } from "../../ui/row.tsx";
import { Strip } from "../../ui/strip.tsx";
import { MINUTE_TICK_MS } from "../../limits.ts";
import { useNow } from "../../useNow.ts";
import { MoreHorizontal } from "../../ui/target-icons.ts";

export function SecurityPage({ onClose }: { onClose: () => void }) {
  const qr = useSignInLink();
  const model = useBrowserSessions({ pollWhileActive: qr.polling });
  const { sessions, loadError, allError, rowErrors, busy, confirmingSelf, confirmingAll, setConfirmingSelf, setConfirmingAll, refresh } = model;
  const now = useNow(MINUTE_TICK_MS);
  const error = loadError ?? qr.error ?? allError ?? Object.values(rowErrors)[0];
  return (
    <TargetPanel place="settings" title="Security & Access" onClose={onClose} mode={sessions ? "scroll" : "fill"}
      strip={sessions && error && <Strip place="settings" id="sessions" {...(loadError ? { action: { label: "Try again", onClick: refresh } } : {})}>{errorLine(error)}</Strip>}
    >
      {!sessions ? loadError ? <LoadFailed onRetry={refresh}>{errorLine(loadError)}</LoadFailed> : <Loader size="page" /> : (
        <>
          <div>
            <TargetSettingsRow label="Sign in on another device" expanded={qr.link !== null} busy={qr.busy}
              onOpen={qr.link ? qr.hide : qr.generate} />
            {qr.link && (qr.expired
              ? <TargetSettingsRow label="Expired" control={<TargetButton busy={qr.busy} onClick={qr.generate}>Create again</TargetButton>} />
              : <div className="flex flex-col items-center gap-2">
                  <QrImage label="Sign-in QR code" text={qr.link.url} />
                  <span>{formatCountdown(qr.remainingMs)} left</span>
                </div>)}
          </div>
          <div>
            <GroupTitle name="Signed-in browsers" action={
              <TargetButton size="small" busy={busy === "all"} off={busy !== null}
                onBlur={() => setConfirmingAll(false)}
                onClick={() => confirmingAll ? model.signOutAll() : setConfirmingAll(true)}>
                {confirmingAll ? "Sign out all?" : "Sign out all"}
              </TargetButton>
            } />
            {sessions.map(session => {
              const name = describeUserAgent(session.userAgent);
              return (
                <TargetSettingsRow key={session.id} label={name} value={session.current ? "This browser" : formatAgo(session.lastSeenAt, now)}
                  busy={busy === "exit:" + session.id}
                  control={
                    <Menu align="end" trigger={<TargetIconButton quiet aria-label={"More for " + name} disabled={busy !== null}><MoreHorizontal /></TargetIconButton>}>
                      <MenuItem name="Sign out" onSelect={() => session.current ? setConfirmingSelf(true) : model.signOut(session)} />
                    </Menu>
                  }
                  question={session.current && confirmingSelf ? {
                    id: session.id, text: "Sign out of this browser?", verb: "Sign out", busy: busy === "exit:" + session.id, off: busy !== null,
                    onConfirm: () => model.signOut(session), onCancel: () => setConfirmingSelf(false),
                  } : null}
                />
              );
            })}
          </div>
        </>
      )}
    </TargetPanel>
  );
}
