import { useState } from "react";
import { createRoot } from "react-dom/client";
import { AreaRoot } from "../ui/area.tsx";
import { TargetButton } from "../ui/button.tsx";
import { applyUiScale, readUiScale, saveUiScale, UI_SCALE_LABELS, UI_SCALES } from "../ui-scale.ts";
import { installUiTheme, saveUiTheme } from "../ui-theme.ts";
import "../styles.css";
import { serveSampleShells, TerminalPart } from "./terminal-part.tsx";

function Page() {
  const [scale, setScale] = useState(readUiScale);
  return (
    <AreaRoot area="workbench">
      <main style={{ height: "100vh", overflow: "auto", padding: "1.5rem", background: "var(--t-base)" }}>
        <div style={{ display: "flex", flexWrap: "wrap", gap: "0.5rem", marginBottom: "1.5rem" }}>
          <TargetButton size="small" onClick={() => saveUiTheme("light")}>Light</TargetButton>
          <TargetButton size="small" onClick={() => saveUiTheme("dark")}>Dark</TargetButton>
          {UI_SCALES.map((name) => (
            <TargetButton key={name} size="small" aria-pressed={scale === name} onClick={() => { saveUiScale(name); setScale(name); }}>{UI_SCALE_LABELS[name]}</TargetButton>
          ))}
        </div>
        <TerminalPart />
      </main>
    </AreaRoot>
  );
}

serveSampleShells();
installUiTheme();
applyUiScale(readUiScale());
createRoot(document.getElementById("root")!).render(<Page />);
