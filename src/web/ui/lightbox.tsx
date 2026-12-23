import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { PreviewFile } from "../components/FilePreview.tsx";
import { useClient, useContentOwner } from "../device-scope.tsx";
import type { Size } from "../image-zoom.ts";
import { cardTarget, holdRead, onReadScopeRemoved, readDevice, type CardOwner } from "../read-scope.ts";
import { useDeviceRead } from "../read-view.ts";
import { useFileActionRun } from "../use-file-actions.ts";
import { useImageStage } from "../use-image-stage.ts";
import { TargetIconButton } from "./button.tsx";
import { TargetWindow } from "./dialog.tsx";
import { LoadFailed } from "./empty.tsx";
import { Loader } from "./loader.tsx";
import { useScrollArea } from "./scroll-area.ts";
import { Download, ExternalLink, Folder, Maximize2, Minus, Plus, X } from "./target-icons.ts";
import { Toast, ToastPlace } from "./toast.tsx";
import { TruncatedText } from "./truncated-text.tsx";

interface LightboxProps {
  file: PreviewFile;
  /** The inline URL used by the thumbnail. Downloads use the original URL. */
  src: string;
  onClose: () => void;
}

function FileControls({ file }: { file: PreviewFile }) {
  const { device } = useClient();
  const { status, writable } = useDeviceRead(device);
  const { available, canOpen, result, busy, run, dismiss } = useFileActionRun(file);
  if (status !== "online") return null;
  const reveal = writable && available;
  const open = reveal && canOpen;
  const retry = result?.kind === "failed" && (result.action === "open" ? open : reveal)
    ? { label: "Try again", onClick: () => void run(result.action), busy: busy !== null }
    : undefined;
  return (
    <>
      <div className="t-lightbox-group" role="group" aria-label="File actions">
        <a className="t-icon-button" href={file.url} download={file.name} aria-label="Download" title="Download"><Download /></a>
        {reveal && (
          <TargetIconButton aria-label="Show in Finder" disabled={busy !== null} onClick={() => void run("reveal")}>
            {busy === "reveal" ? <Loader size="button" /> : <Folder />}
          </TargetIconButton>
        )}
        {open && (
          <TargetIconButton aria-label="Open with default app" disabled={busy !== null} onClick={() => void run("open")}>
            {busy === "open" ? <Loader size="button" /> : <ExternalLink />}
          </TargetIconButton>
        )}
      </div>
      {result && (!busy || busy === result.action) && (
        <div className="t-lightbox-notice">
          <ToastPlace>
            {result.kind === "failed" ? (
              <Toast id={result.action} kind="error" action={retry} onDismiss={dismiss}>
                {result.action === "open" ? "Couldn’t open the file" : "Couldn’t show the file"}
              </Toast>
            ) : !busy && (
              <Toast id="copy-used" kind="done" onDismiss={dismiss}>The original file is gone. Showing the copy saved when it was sent</Toast>
            )}
          </ToastPlace>
        </div>
      )}
    </>
  );
}

function ZoomControls({ zoom }: { zoom: ReturnType<typeof useImageStage> }) {
  return (
    <div className="t-lightbox-group" role="group" aria-label="Zoom">
      <TargetIconButton aria-label="Zoom out" title="Zoom out (-)" onClick={() => zoom.step(-1)}><Minus /></TargetIconButton>
      <TargetIconButton aria-label="Actual size" title="Actual size (1)" className="t-lightbox-percent" onClick={zoom.actual}>
        <output aria-label="Zoom level">{zoom.percent}</output>
      </TargetIconButton>
      <TargetIconButton aria-label="Zoom in" title="Zoom in (+)" onClick={() => zoom.step(1)}><Plus /></TargetIconButton>
      <TargetIconButton aria-label="Fit" title="Fit to window (0)" aria-pressed={zoom.fitted} onClick={zoom.fit}><Maximize2 /></TargetIconButton>
    </div>
  );
}

function Picture({ file, src, onClose }: LightboxProps) {
  const [image, setImage] = useState<Size | null>(null);
  const [failed, setFailed] = useState(false);
  const close = useRef<HTMLButtonElement>(null);
  const scroll = useScrollArea<HTMLDivElement>();
  const zoom = useImageStage(image, onClose);
  const retry = () => {
    close.current?.focus({ preventScroll: true });
    setFailed(false);
  };
  return (
    <TargetWindow open width="image" label={file.name} onClose={onClose} onKeyDown={zoom.onKeyDown}>
      <div className="t-lightbox-stage" data-image-stage {...zoom.stage}>
        {!failed && (
          <img
            className="t-lightbox-image"
            src={src}
            alt={file.name}
            draggable={false}
            hidden={!image}
            style={zoom.style}
            onLoad={({ currentTarget }) => setImage({ w: currentTarget.naturalWidth, h: currentTarget.naturalHeight })}
            onError={() => { setImage(null); setFailed(true); zoom.fit(); }}
            onDoubleClick={zoom.onDoubleClick}
          />
        )}
      </div>
      <TruncatedText className="t-lightbox-name">{file.name}</TruncatedText>
      <TargetIconButton ref={close} className="t-lightbox-close" size="large" aria-label="Close" title="Close (Esc)" onClick={onClose}><X /></TargetIconButton>
      {image ? (
        <div className="t-lightbox-tools">
          <ZoomControls zoom={zoom} />
          {!file.url.startsWith("blob:") && <FileControls file={file} />}
        </div>
      ) : (
        <div ref={scroll} className="t-lightbox-state">
          {failed ? <LoadFailed onRetry={retry}>Can’t open {file.name}</LoadFailed> : <Loader size="page" />}
        </div>
      )}
    </TargetWindow>
  );
}

export function TargetLightbox({ file, src, onClose, owner: origin }: LightboxProps & { owner?: CardOwner }) {
  const device = readDevice(useClient().device);
  const context = useContentOwner();
  const owner = origin ?? context;
  const pmId = file.target?.kind === "project" ? file.target.pmId : owner.pmId;
  const [access] = useState(() => ({
    device, pmId, conversationId: owner.conversationId,
    held: holdRead(cardTarget(device, file.target?.kind === "project" ? { pmId: file.target.pmId } : owner)),
  }));
  const held = useSyncExternalStore(onReadScopeRemoved, access.held);
  const shown = held && device === access.device && access.pmId === pmId && owner.conversationId === access.conversationId;
  useEffect(() => { if (!shown) onClose(); }, [shown, onClose]);
  if (!shown) return null;
  return <Picture key={JSON.stringify([src, file.name, file.url, file.target])} file={file} src={src} onClose={onClose} />;
}
