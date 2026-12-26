import { TargetSettingsRow } from "../../components/SettingsList.tsx";
import { errorLine } from "../../format.ts";
import { openExternalBrowserPage, useProviderSignIn } from "../../provider-sign-in.ts";
import { TargetButton } from "../../ui/button.tsx";
import { TargetField } from "../../ui/input.tsx";
import { TargetSelect } from "../../ui/select.tsx";
import { ProviderJob } from "./ProviderJob.tsx";
import { Strip } from "../../ui/strip.tsx";

export function ProviderSignIn(props: Parameters<typeof useProviderSignIn>[0] & { off: boolean }) {
  const sign = useProviderSignIn(props);
  const { activeFlow: flow, selection, variants, submitting, linkCopy, codeCopy } = sign;
  const { targets, selectedMethod: method, targetId, variantId } = selection;
  const verifying = props.item.authFlow?.phase === "verifying";
  const locked = submitting || props.off || verifying || props.item.job?.phase === "running";
  const cancel = <TargetButton off={props.off} onClick={() => void sign.handleCancelFlow()}>Cancel</TargetButton>;
  const device = sign.isDeviceCodeActive || method?.kind === "device_code";
  const key = method?.kind === "api_key";
  const url = device ? flow?.verificationUrl : flow?.authorizeUrl;
  const value = key ? sign.apiKey : sign.manualInput;
  const submit = key ? sign.handleSaveApiKey : sign.handleSubmitManual;
  const error = sign.displayedError ?? props.model.rowErrors[props.item.vendor];
  const writeLocked = locked || !!props.model.busyKey;
  const waiting = device ? flow?.userCode ?? "Getting device code…" : "Waiting for your browser";
  const enter = key || (flow && !device && flow.manualInput !== "none");
  return (
    <>
      {error && <Strip place="settings">{errorLine(error)}</Strip>}
      {(linkCopy.failed || codeCopy.failed) && <Strip place="settings">Couldn’t copy</Strip>}
      <div>
        {targets && <TargetSettingsRow label="Model provider" control={<TargetSelect label="Model provider" value={targetId ?? ""}
          options={targets.map(t => ({ value: t.id, label: t.configured ? `${t.label} (Configured)` : t.label }))}
          onValueChange={sign.handleTargetChange} disabled={locked || !!flow} />} />}
        {method && <TargetSettingsRow label="Sign in with" control={<TargetSelect label="Sign in with" value={method.id}
          options={selection.visibleMethods.map(m => ({ value: m.id, label: m.label }))} disabled={props.off || verifying || selection.visibleMethods.length < 2}
          onValueChange={sign.handleMethodChange} />} />}
        {variants && <TargetSettingsRow label="Account type" control={<TargetSelect label="Account type" value={variantId ?? ""}
          options={variants.map(v => ({ value: v.id, label: v.label }))} disabled={locked || !!flow} onValueChange={selection.setVariantId} />} />}
        {(verifying ? props.item.authFlow : flow)?.ownedByOtherClient ? <TargetSettingsRow label="Sign-in is open in another window" />
          : verifying ? <TargetSettingsRow label="Verifying…" swap={{ busy: true, buttons: cancel }} /> : (
          <>
            {flow ? (
              <>
                <TargetSettingsRow label={waiting} swap={{ busy: !flow.userCode, buttons: (
                  <>
                    {flow.userCode && <TargetButton onClick={() => codeCopy.copy(flow.userCode!)}>{codeCopy.copied ? "Copied" : "Copy code"}</TargetButton>}
                    {cancel}
                  </>
                ) }} />
                {url && <TargetSettingsRow label={device ? "Open verification page" : "Open sign-in page"} onOpen={() => openExternalBrowserPage(url)}
                  control={<TargetButton onClick={() => linkCopy.copy(url)}>{linkCopy.copied ? "Copied" : "Copy link"}</TargetButton>} />}
              </>
            ) : !key && <TargetSettingsRow label="" control={<TargetButton kind="main" off={locked} busy={submitting} onClick={() => void sign.handleStartInteractive()}>
              {device ? "Get device code" : props.model.isRemoteTarget ? "Open sign-in page" : "Continue in browser"}
            </TargetButton>} />}
            {enter && <TargetSettingsRow label={key ? method.label : "Or paste the code"} swap={{
              keepsLabel: true,
              field: <TargetField type={key ? "password" : "text"} aria-label={key ? method.label : "Paste code or redirect URL"}
                placeholder={key ? method.placeholder : "Code or redirect URL"} value={value} disabled={writeLocked}
                autoCorrect="off" autoCapitalize="none" autoComplete="off" spellCheck={false}
                onChange={e => (key ? sign.setApiKey : sign.setManualInput)(e.target.value)}
                onKeyDown={e => { if (!writeLocked && e.key === "Enter" && !e.nativeEvent.isComposing) void submit(e); }} />,
              buttons: <TargetButton off={writeLocked || !value.trim()} busy={submitting} onClick={(event) => void submit(event)}>{key ? "Save" : "Submit"}</TargetButton>,
            }} />}
          </>
        )}
      </div>
      {!props.returnToAccount && !verifying && !flow && (props.item.canUpdate || props.item.job?.kind === "update") && (
        <div><ProviderJob named={false} item={props.item} model={props.model} off={submitting || props.off} /></div>
      )}
    </>
  );
}
