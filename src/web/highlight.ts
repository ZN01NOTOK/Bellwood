const THEME = "github-light";

// github-light tokens under 4.5:1 on the --panel code background, swapped for the nearest light-palette colors that pass.
export const CODE_COLOR_REPLACEMENTS: Readonly<Record<string, string>> = {
  "#d73a49": "#cf222e",
  "#22863a": "#1a7f37",
  "#e36209": "#bc4c00",
  "#6a737d": "#59636e",
};

export async function highlightHtml(code: string, language: string, dark = false): Promise<string> {
  const { codeToHtml } = await import("shiki");
  if (dark) return codeToHtml(code, {
    lang: language, theme: "github-dark",
    colorReplacements: {
      "#6a737d": "#a2b0bf", "#79b8ff": "#88caff", "#9ecbff": "#9de4da",
      "#b392f0": "#cdb4ff", "#f97583": "#ff9f9f", "#85e89d": "#90dfac", "#ffab70": "#ffc48c",
    },
  });
  return codeToHtml(code, { lang: language, theme: THEME, colorReplacements: { ...CODE_COLOR_REPLACEMENTS } });
}
