import { useState } from "react";
import { createRoot } from "react-dom/client";
import { createStore } from "zustand";
import { serverInfoFor } from "../../shared/index.ts";
import { createClient } from "../client.ts";
import type { PreviewFile } from "../components/FilePreview.tsx";
import { DeviceScope } from "../device-scope.tsx";
import { LOCAL_DEVICE, type DeviceRead } from "../devices.ts";
import { DeviceReadsProvider } from "../read-view.ts";
import { TargetImage } from "../ui/image.tsx";
import { TargetLightbox } from "../ui/lightbox.tsx";
import "../styles.css";

const asked = new URLSearchParams(location.search);
document.documentElement.dataset.uiTheme = asked.get("theme") ?? "light";
document.documentElement.dataset.uiScale = asked.get("scale") ?? "md";
const sample = asked.get("sample");
const url = new URL("../../../docs/screenshots/readme/workspace-en.png", import.meta.url).href;
const file: PreviewFile = {
  name: sample === "long" ? "Workspace ".repeat(30) + "preview.png" : "Workspace.png",
  mime: "image/png", size: null, url, target: { kind: "sent", messageId: 1, index: 0 },
};
const reads = createStore(() => new Map<string, DeviceRead>([[LOCAL_DEVICE, {
  status: sample === "offline" ? "offline" : "online", lastOnlineAt: 1, writable: sample !== "readonly",
}]]));
const client = createClient(null);
let fail = sample === "action";
client.postFileAction = async () => {
  if (fail) {
    fail = false;
    throw new Error("Sample failure");
  }
  return { target: sample === "copy" ? "copy" : "original" };
};

function Sample() {
  const [open, setOpen] = useState(true);
  const src = sample === "failed" ? "data:image/png;base64,AA==" : url + "?full";
  return (
    <main className="h-screen p-8" style={{ background: "var(--t-base)" }}>
      <TargetImage src={url} alt={file.name} onOpen={() => setOpen(true)} />
      {open && <TargetLightbox src={src} file={file} onClose={() => setOpen(false)} />}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <DeviceReadsProvider value={reads}>
    <DeviceScope client={client} server={serverInfoFor("darwin")}><Sample /></DeviceScope>
  </DeviceReadsProvider>,
);
