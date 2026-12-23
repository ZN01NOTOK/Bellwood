import { memo, useMemo, useState, type Ref } from "react";
import { MAX_PREVIEW_CSV_ROWS, MAX_PREVIEW_TEXT_BYTES } from "../../shared/limits.ts";
import { previewKindOfFile, resolveInlinePreviewUrl } from "../components/FileActions.tsx";
import type { PreviewFile } from "../components/FilePreview.tsx";
import { parseCsv } from "../csv.ts";
import { LoadFailed } from "./empty.tsx";
import { useScrollArea } from "./scroll-area.ts";
import { Strip } from "./strip.tsx";

function rowCount(total: number, truncated: boolean) {
  if (truncated) return `Only the first ${MAX_PREVIEW_TEXT_BYTES / (1024 * 1024)} MB is shown`;
  if (total > MAX_PREVIEW_CSV_ROWS) return `${total} rows, showing the first ${MAX_PREVIEW_CSV_ROWS}`;
  return total === 1 ? "1 row" : `${total} rows`;
}

export const TargetCsv = memo(function TargetCsv({ name, text, truncated, bodyRef }: {
  name: string;
  text: string;
  truncated: boolean;
  bodyRef?: Ref<HTMLDivElement>;
}) {
  const { rows, total } = useMemo(() => parseCsv(text, name.toLowerCase().endsWith(".tsv") ? "\t" : ",", MAX_PREVIEW_CSV_ROWS), [text, name]);
  const [header, ...data] = rows;
  return (
    <>
      <Strip news>{rowCount(total, truncated)}</Strip>
      <div className="t-table t-csv" ref={useScrollArea(bodyRef)} tabIndex={0} role="group" aria-label={name}>
        {header && (
          <table aria-label={name}>
            <thead><tr>{header.map((cell, index) => <th scope="col" key={index}>{cell}</th>)}</tr></thead>
            <tbody>
              {data.map((row, index) => <tr key={index}>{row.map((cell, column) => <td key={column}>{cell}</td>)}</tr>)}
            </tbody>
          </table>
        )}
      </div>
    </>
  );
});

interface InlineFileProps {
  file: PreviewFile;
  onRetry: () => void;
}

export function TargetInlineFile({ file, onRetry }: InlineFileProps) {
  return <InlineContent key={JSON.stringify([file.url, file.name, file.mime])} file={file} onRetry={onRetry} />;
}

function InlineContent({ file, onRetry }: InlineFileProps) {
  const [failed, setFailed] = useState(false);
  const fail = () => setFailed(true);
  const src = resolveInlinePreviewUrl(file.url);
  const { name } = file;
  if (!failed) {
    switch (previewKindOfFile(file)) {
      case "html":
        return <iframe className="t-inline-file" title={name} sandbox="allow-scripts" src={src} onError={fail} />;
      case "pdf":
        // The native PDF viewer needs an unsandboxed frame. The file service still sends its CSP sandbox.
        return <iframe className="t-inline-file" title={name} src={src} onError={fail} />;
      case "video":
        return <video className="t-inline-file" aria-label={name} src={src} controls preload="metadata" playsInline onError={fail} />;
      case "audio":
        return <div className="t-file-audio"><audio aria-label={name} src={src} controls onError={fail} /></div>;
    }
  }
  return <LoadFailed onRetry={onRetry}>Can’t open {name}</LoadFailed>;
}
