import { useRef } from "react";
import type { AccountStatusView } from "../../../shared/index.ts";
import { TargetSettingsRow } from "../../components/SettingsList.tsx";
import type { RelayDraftApi } from "../../settings-drafts.ts";
import { TargetButton, TargetIconButton } from "../../ui/button.tsx";
import { TargetField } from "../../ui/input.tsx";
import { Loader } from "../../ui/loader.tsx";
import { Menu, MenuItem } from "../../ui/menu.tsx";
import { GroupTitle } from "../../ui/row.tsx";
import { MoreHorizontal, X } from "../../ui/target-icons.ts";
import { AnswerButton } from "./AnswerButton.tsx";
import type { Computers } from "./computers-model.ts";
import { JoinRow } from "./JoinRow.tsx";
import { useKeptFocus } from "./version-check.ts";

/** The GitHub account that links the computers: signing in, joining and signing out. */
export function AccountGroup({ status, computers, relayDraft }: { status: AccountStatusView; computers: Computers; relayDraft: RelayDraftApi }) {
  const { busy, locked, relayError, asksSignOut, act, closeRelay, ask, keep: keepAccount } = computers;
  const control = useRef<HTMLElement | null>(null);
  const keep = (element: HTMLElement | null) => { control.current = element; };
  useKeptFocus(control, `${status.state} ${relayDraft.open}`);
  const signIn = () => {
    if (!locked) act({ kind: "sign-in" });
  };
  const isAwaiting = status.state === "awaiting_approval";

  return (
    <div>
      <GroupTitle name="Account" />
      {status.state === "signed_out" && (
        <>
          <TargetSettingsRow
            label="GitHub"
            control={<TargetButton ref={relayDraft.open ? undefined : keep} aria-label="Sign in with GitHub" kind="main" busy={busy === "login"} off={locked} onClick={signIn}>Sign in</TargetButton>}
          />
          {relayDraft.open ? (
            <div className="ns-line">
              <span className="ns-line-text">Relay</span>
              <div className="ns-line-relay">
                <TargetField
                  ref={keep}
                  aria-label="Relay URL"
                  type="url"
                  inputMode="url"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  placeholder="https://relay.example.com"
                  value={relayDraft.url}
                  readOnly={busy !== null}
                  error={relayError}
                  onChange={(event) => relayDraft.setUrl(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && !event.nativeEvent.isComposing) signIn();
                  }}
                />
              </div>
              <div className="ns-line-end">
                <TargetIconButton quiet aria-label="Use default" disabled={busy !== null} onClick={closeRelay}><X /></TargetIconButton>
              </div>
            </div>
          ) : (
            <TargetSettingsRow label="Use my own relay" onOpen={() => relayDraft.setOpen(true)} />
          )}
        </>
      )}
      {status.state === "signing_in" && (
        <div role="group" aria-label={`Enter ${status.userCode} on GitHub`} className="ns-line">
          <div className="ns-line-text">
            <Loader size="button" />
            <span className="min-w-0 wrap-anywhere">{`Enter ${status.userCode} on GitHub`}</span>
          </div>
          <div className="ns-line-end">
            <AnswerButton about={status.userCode} name="Cancel" busy={busy === "cancel"} off={locked} onAnswer={() => act({ kind: "cancel" })} />
            <AnswerButton about={status.userCode} name="Open page" kind="main" buttonRef={keep} onAnswer={() => void window.open(status.verificationUri, "_blank", "noopener")} />
          </div>
        </div>
      )}
      {(status.state === "signed_in" || isAwaiting) && (
        <TargetSettingsRow
          label="GitHub"
          value={status.login.login}
          control={(
            <Menu align="end" trigger={<TargetIconButton ref={keep} quiet aria-label="More for GitHub" disabled={locked}><MoreHorizontal /></TargetIconButton>}>
              <MenuItem name="Sign out" onSelect={() => ask({ kind: "sign-out" })} />
            </Menu>
          )}
          question={asksSignOut ? {
            id: `sign-out:${status.login.userId}`,
            text: isAwaiting ? "Sign out?" : "Sign out? Your other computers disappear from here.",
            verb: "Sign out",
            busy: busy !== null,
            onConfirm: () => act({ kind: "sign-out" }),
            onCancel: keepAccount,
          } : null}
        />
      )}
      {status.state === "awaiting_approval" && (status.approval === null
        ? <TargetSettingsRow label="Waiting for approval" busy />
        : <JoinRow key={status.approval.requestId} approval={status.approval} joining main computers={computers} />)}
    </div>
  );
}
