import { useRef } from "react";
import type { MeshApprovalView } from "../../../shared/index.ts";
import { TargetSettingsRow } from "../../components/SettingsList.tsx";
import { TargetButton } from "../../ui/button.tsx";
import { Loader } from "../../ui/loader.tsx";
import { AnswerButton } from "./AnswerButton.tsx";
import type { Computers } from "./computers-model.ts";
import { useKeptFocus } from "./version-check.ts";

/** One computer that joins the account: ask for the number, compare it, and wait until the other side has too. */
export function JoinRow({ approval, joining = false, main = false, computers }: {
  approval: MeshApprovalView;
  /** This computer is the one that joins. */
  joining?: boolean;
  /** Its button is the one blue button of the page. */
  main?: boolean;
  computers: Computers;
}) {
  const { requestId, sas, device: { name }, localConfirmed = false } = approval;
  const { busy, locked, act } = computers;
  const control = useRef<HTMLElement | null>(null);
  const keep = (element: HTMLElement | null) => { control.current = element; };
  useKeptFocus(control, `${sas} ${localConfirmed}`);
  const isOff = (own: string) => locked || (busy !== null && busy !== own);

  if (sas === null) {
    if (joining) return <TargetSettingsRow label={`Approve on ${name}`} busy />;
    const own = `begin:${requestId}`;
    return (
      <TargetSettingsRow
        label={name}
        control={<TargetButton ref={keep} aria-label={`Verify ${name}`} kind={main ? "main" : "line"} busy={busy === own} off={isOff(own)} onClick={() => act({ kind: "verify", approval })}>Verify</TargetButton>}
      />
    );
  }
  const code = `${sas.slice(0, 3)} ${sas.slice(3)}`;
  const about = JSON.stringify([requestId, sas, localConfirmed]);
  const text = localConfirmed ? `Confirm ${code} on ${name}` : `Is ${name} showing ${code}?`;
  const no = `answer:reject:${requestId}`;
  const yes = `answer:match:${requestId}`;
  return (
    <div role="group" aria-label={text} className="ns-line">
      <div className="ns-line-text">
        {localConfirmed && <Loader size="button" />}
        <span className="min-w-0 wrap-anywhere tabular-nums">{text}</span>
      </div>
      <div className="ns-line-end">
        <AnswerButton about={about} name={localConfirmed ? "Cancel" : "No"} buttonRef={keep} busy={busy === no} off={isOff(no)} onAnswer={() => act({ kind: "reject", approval })} />
        {!localConfirmed && <AnswerButton about={about} name="Yes" kind={main ? "main" : "line"} busy={busy === yes} off={isOff(yes)} onAnswer={() => act({ kind: "match", approval })} />}
      </div>
    </div>
  );
}
