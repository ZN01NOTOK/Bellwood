import { BusyIcon } from "../ui/status-glyphs.tsx";
import { describeUserAgent, formatCountdown, userAgentDevice } from "../browser-sessions.ts";
import { useBrowserSessions, useSignInLink } from "../settings-model.ts";
import { PlatformIcon } from "./DeviceBadges.tsx";
import { QrImage as QrCode } from "./QrCode.tsx";
import { TimeAgo } from "./TimeAgo.tsx";
import { InfoAction, RowError, SettingsGroup, SettingsRow } from "./SettingsList.tsx";

export function BrowserSessionsSettings({ onSignedOut }: { onSignedOut?: () => void }) {
  const signIn = useSignInLink();
  const {
    sessions,
    loadError,
    rowErrors,
    allError,
    busy,
    confirmingSelf,
    setConfirmingSelf,
    confirmingAll,
    setConfirmingAll,
    signOut,
    signOutAll,
  } = useBrowserSessions({
    pollWhileActive: signIn.polling,
    ...(onSignedOut !== undefined ? { onSignedOut } : {}),
  });

  return (
    <>
      <SettingsGroup label="Sign in on another device">
        <SettingsRow label="Sign in on another device" error={signIn.error}>
          {(id) => (
            <InfoAction
              id={id}
              aria-label={signIn.link === null ? "Show QR code" : "Hide"}
              disabled={signIn.busy}
              onClick={() => (signIn.link === null ? signIn.generate() : signIn.hide())}
            >
              {signIn.busy && <BusyIcon className="size-3.5" aria-hidden="true" />}
              {signIn.link === null ? "Show QR code" : "Hide"}
            </InfoAction>
          )}
        </SettingsRow>
        {signIn.link !== null && (
          <div className="flex flex-col items-center gap-2 py-3">
            {signIn.expired ? (
              <>
                <p className="text-minor text-muted-foreground">Expired</p>
                <InfoAction disabled={signIn.busy} onClick={signIn.generate}>
                  Regenerate
                </InfoAction>
              </>
            ) : (
              <>
                <QrCode text={signIn.link.url} label="Sign-in QR code" className="size-40 rounded-sm border border-border" />
                <p className="info-val text-minor tabular-nums">{formatCountdown(signIn.remainingMs)}</p>
              </>
            )}
          </div>
        )}
      </SettingsGroup>
      <SettingsGroup
        title="Signed-in browsers"
        action={
          <InfoAction
            danger
            aria-label={confirmingAll ? "Confirm sign out all" : "Sign out all"}
            disabled={busy !== null || sessions === null}
            onClick={() => (confirmingAll ? signOutAll() : setConfirmingAll(true))}
            onBlur={() => setConfirmingAll(false)}
          >
            {busy === "all" && <BusyIcon className="size-4" aria-hidden="true" />}
            {confirmingAll ? "Confirm sign out all" : "Sign out all"}
          </InfoAction>
        }
      >
        {sessions === null && loadError === null && (
          <div className="flex h-14 items-center justify-center">
            <BusyIcon className="size-4 text-muted-foreground" aria-label="Loading" />
          </div>
        )}
        {loadError !== null && (
          <div className="py-2">
            <RowError error={loadError} />
          </div>
        )}
        {allError && (
          <div className="py-2">
            <RowError error={allError} />
          </div>
        )}
        {sessions?.map((session) => {
          const name = describeUserAgent(session.userAgent);
          const confirming = session.current && confirmingSelf;
          return (
            <SettingsRow
              key={session.id}
              label={name}
              badge={session.current ? <span className="tool-badge type-pill shrink-0 px-2 py-0.5">This browser</span> : undefined}
              detail={
                <span className="tabular-nums">
                  Active <TimeAgo at={session.lastSeenAt} />
                </span>
              }
              icon={<PlatformIcon platform={userAgentDevice(session.userAgent)} size="inherit" />}
              error={rowErrors[session.id]}
            >
              {(id) =>
                confirming ? (
                  <span className="info-actions">
                    <InfoAction disabled={busy !== null} onClick={() => setConfirmingSelf(false)}>
                      Cancel
                    </InfoAction>
                    <InfoAction id={id} danger aria-label="Confirm sign out" disabled={busy !== null} onClick={() => signOut(session)}>
                      {busy === `exit:${session.id}` && <BusyIcon className="size-4" aria-hidden="true" />}Sign out
                    </InfoAction>
                  </span>
                ) : (
                  <InfoAction
                    id={id}
                    danger={!session.current}
                    aria-label={`Sign out ${name}`}
                    disabled={busy !== null}
                    onClick={() => (session.current ? setConfirmingSelf(true) : signOut(session))}
                  >
                    {busy === `exit:${session.id}` && <BusyIcon className="size-4" aria-hidden="true" />}Sign out
                  </InfoAction>
                )
              }
            </SettingsRow>
          );
        })}
      </SettingsGroup>
    </>
  );
}
