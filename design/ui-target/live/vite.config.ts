import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

/** Puts the script and the styles into the page, so one file opens without a server or a network. */
const oneFile: Plugin = {
  name: "one-file",
  enforce: "post",
  generateBundle(_options, bundle) {
    const page = Object.values(bundle).find((file) => file.type === "asset" && file.fileName.endsWith(".html"));
    if (page?.type !== "asset") throw new Error("The build has no page");
    let html = String(page.source);
    for (const file of Object.values(bundle)) {
      if (file === page) continue;
      const code = file.type === "chunk" ? file.code : String(file.source);
      const tag = file.type === "chunk"
        ? new RegExp(`<script[^>]*src="[^"]*${file.fileName}"[^>]*></script>`)
        : new RegExp(`<link[^>]*href="[^"]*${file.fileName}"[^>]*>`);
      if (!tag.test(html)) throw new Error(`${file.fileName} is not in the page, so it would be lost`);
      html = file.type === "chunk"
        ? html.replace(tag, "").replace("</body>", () => `<script type="module">${code.replaceAll("</script", "<\\/script")}</script></body>`)
        : html.replace(tag, () => `<style>${code}</style>`);
      delete bundle[file.fileName];
    }
    page.source = html;
  },
};

export default defineConfig({
  root: import.meta.dirname,
  plugins: [react(), tailwindcss(), oneFile],
  build: { outDir: "dist", emptyOutDir: true, modulePreload: false, cssCodeSplit: false, assetsInlineLimit: Number.MAX_SAFE_INTEGER, rolldownOptions: { output: { codeSplitting: false } } },
});
