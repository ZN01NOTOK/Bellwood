import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { TargetCsv, TargetInlineFile } from "../ui/file-content.tsx";
import { Loader } from "../ui/loader.tsx";
import { TargetPanel } from "../ui/panel.tsx";
import { CSV, HTML, sampleAudio, samplePdf, sampleVideo } from "./sample-files.ts";
import "../styles.css";

const query = new URLSearchParams(location.search);
document.documentElement.dataset.uiTheme = query.get("theme") ?? "light";
document.documentElement.dataset.uiScale = query.get("scale") ?? "md";

function Sample({ name, blob }: { name: string; blob: Blob }) {
  const [attempt, setAttempt] = useState(0);
  const [url, setUrl] = useState("");
  useEffect(() => {
    const src = URL.createObjectURL(blob);
    setUrl(src);
    return () => URL.revokeObjectURL(src);
  }, [blob]);
  if (!url) return <Loader size="page" />;
  const file = { name, url, mime: blob.type, size: blob.size, target: null };
  return <TargetInlineFile key={attempt} file={file} onRetry={() => setAttempt(n => n + 1)} />;
}

const pdf = samplePdf();
const audio = sampleAudio();

function Samples() {
  const [video, setVideo] = useState<Blob>();
  useEffect(() => {
    void sampleVideo().then(setVideo, () => setVideo(new Blob([], { type: "video/webm" })));
  }, []);
  return (
    <main className="flex h-screen flex-wrap content-start gap-8 overflow-auto p-8" style={{ background: "var(--t-base)" }}>
      <div className="flex h-96 w-72"><TargetPanel title="refunds.csv" mode="fill"><TargetCsv name="refunds.csv" text={CSV} truncated={false} /></TargetPanel></div>
      <div className="flex h-96 w-92"><TargetPanel title="report.html" mode="fill"><Sample name="report.html" blob={HTML} /></TargetPanel></div>
      <div className="flex h-96 w-92"><TargetPanel title="report.pdf" mode="fill"><Sample name="report.pdf" blob={pdf} /></TargetPanel></div>
      <div className="flex h-96 w-92"><TargetPanel title="clip.webm" mode="fill">{video && <Sample name="clip.webm" blob={video} />}</TargetPanel></div>
      <div className="flex h-96 w-92"><TargetPanel title="recording.wav" mode="fill"><Sample name="recording.wav" blob={audio} /></TargetPanel></div>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<Samples />);
