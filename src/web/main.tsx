import { QueryClientProvider } from "@tanstack/react-query";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import { startDesktop } from "./desktop-start.ts";
import { screens as chat } from "./next/chat/screens.ts";
import { screens as profile } from "./next/profile/screens.ts";
import { screens as settings } from "./next/settings/screens.ts";
import { screens as workbench } from "./next/workbench/screens.ts";
import { installPreloadRecovery } from "./preload-recovery.ts";
import { registerServiceWorker } from "./pwa.ts";
import { queryClient } from "./query-client.ts";
import { applyUiScale, readUiScale } from "./ui-scale.ts";
import { installUiTheme } from "./ui-theme.ts";
import "./styles.css";

// Apply local preferences before the first render to avoid a flash.
applyUiScale(readUiScale());
installUiTheme();
installPreloadRecovery();
if (import.meta.env.MODE === "desktop-progress") startDesktop([settings, profile, chat, workbench].flat().length);

const root = document.getElementById("root");
if (!root) throw new Error("#root not found");
createRoot(root).render(
  <QueryClientProvider client={queryClient}>
    <App />
  </QueryClientProvider>,
);
registerServiceWorker();
