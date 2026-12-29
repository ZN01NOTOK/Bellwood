import type { TargetColor } from "../../shared/ui-target.ts";
import { FileText, Video } from "./target-icons.ts";

type Hue = Uncapitalize<Extract<TargetColor, `file${string}`> extends `file${infer Name}` ? Name : never>;
const solid = (hue: Hue, path: string, accent?: Hue, detail?: string) => ({ hue, path, accent, detail, stroke: false });
const line = (hue: Hue, path: string, accent?: Hue, detail?: string) => ({ hue, path, accent, detail, stroke: true });

const marks = {
  markdown: solid("blue", "M0 13V3h2.3l2.5 4.2L7.3 3h2.2v10H7.3V6.9L4.8 11 2.2 6.9V13Z", "sky", "M12 3h2.2v6H16l-3 4-3-4h2Z"),
  text: line("slate", "M2 3.5h12M2 8h12M2 12.5h8"),
  pdf: solid("rose", "M2 3q0-2 2-2h5l5 5v7q0 2-2 2H4q-2 0-2-2ZM9 2v4h4ZM4 8v1.5h8V8Zm0 3v1.5h5V11Z"),
  word: solid("blue", "M0 3h2.7l1.9 7 2-7h2.8l2 7 1.9-7H16l-3.2 11H10L8 7l-2 7H3.2Z"),
  sheet: solid("green", "M2 2h2.8l2 3.6L9 2h2.7L8.2 7.7 12 14H9.1l-2.4-4-2.4 4H1.5l3.8-6.3Z", "teal", "M13 2h2v3h-2zm0 4.5h2v3h-2zm0 4.5h2v3h-2z"),
  slides: solid("orange", "M7.5 1A7 7 0 1 0 15 8.5H7.5Z", "gold", "M9 1v6h6A7 7 0 0 0 9 1"),
  csv: solid("teal", "M1 3q0-1 1-1h12q1 0 1 1v2H1ZM1 6.5h3.5v3H1zm5 0h4v3H6zm5.5 0H15v3h-3.5zM1 11h3.5v3H1zm5 0h4v3H6zm5.5 0H15v3h-3.5z"),
  archive: solid("gold", "M2 3q0-2 2-2h8q2 0 2 2v10q0 2-2 2H4q-2 0-2-2ZM6 1v2h2V1ZM8 3v2h2V3ZM6 5v2h2V5ZM8 7v2h2V7ZM6 10v3h4v-3Z"),
  audio: solid("pink", "M5 4l9-2v9a2.8 2.4 0 1 1-2-2.3V6L7 7v6a2.8 2.4 0 1 1-2-2.3Z"),
  image: line("green", "M3 2h10q1.5 0 1.5 1.5v9Q14.5 14 13 14H3q-1.5 0-1.5-1.5v-9Q1.5 2 3 2ZM2 12l4-4 3 3 2-2 3 3", "teal", "M11 5.5a1.4 1.4 0 1 1-2.8 0 1.4 1.4 0 1 1 2.8 0"),
  design: solid("pink", "M8 1l7 4-7 4-7-4Z", "violet", "M1 7l7 4 7-4v2l-7 4-7-4ZM1 11l7 4 7-4v1.5L8 16l-7-3.5Z"),
  vector: line("violet", "M8 2 2 8l3 5h6l3-5ZM8 2v5M5 15h6", "pink", "M6.5 8.5a1.5 1.5 0 1 0 3 0 1.5 1.5 0 1 0-3 0"),
  font: line("slate", "M1 13.5 5.5 2 10 13.5M3 9h5M13 7v6.5M11 7h4"),
  database: line("sky", "M2 4a6 2.5 0 1 0 12 0 6 2.5 0 1 0-12 0v8a6 2.5 0 0 0 12 0V4M2 8a6 2.5 0 0 0 12 0"),
  log: line("slate", "M1.5 3h.1m3.4 0h9M1.5 8h.1M5 8h6m-9.5 5h.1M5 13h8"),
  package: solid("orange", "M1 5.5 7.2 9v6.5L1 12Zm14 0L8.8 9v6.5L15 12Z", "gold", "M1.5 4 8 .5 14.5 4 8 7.6Z"),
  settings: line("slate", "M2 4h2m4 0h6M2 12h6m4 0h2M4 4a2 2 0 1 0 4 0 2 2 0 1 0-4 0M8 12a2 2 0 1 0 4 0 2 2 0 1 0-4 0"),
  json: line("gold", "M6 1.5Q3.5 1.5 3.5 4v2Q3.5 8 1 8q2.5 0 2.5 2v2q0 2.5 2.5 2.5M10 1.5q2.5 0 2.5 2.5v2q0 2 2.5 2-2.5 0-2.5 2v2q0 2.5-2.5 2.5"),
  yaml: line("rose", "M2 2v9q0 2 2 2h2M2 7h4M6 2h8M9 7h5m-5 6h4"),
  html: line("orange", "M5 4 1 8l4 4m6-8 4 4-4 4M9.5 2 6.5 14"),
  css: line("sky", "M6 2 4 14M12 2l-2 12M2 6h12M1 10h12"),
  code: line("slate", "M6 3 1 8l5 5m4-10 5 5-5 5"),
  shell: line("teal", "M2 3l5 5-5 5m6 0h6"),
  js: line("gold", "M6 3v7a2.5 2.5 0 0 1-5 0M14 4C10 1 7 6 11 8s3 7-2 4"),
  ts: line("blue", "M1 3.5h6M4 4v9M14 4C10 1 7 6 11 8s3 7-2 4"),
  jsx: line("sky", "M2 2h4v6a2.5 2.5 0 0 1-5 0M9 4l6 9m0-9-6 9"),
  tsx: line("violet", "M1 3.5h6M4 4v9M9 4l6 9m0-9-6 9"),
  python: line("blue", "M2 13V3h3a3 3 0 0 1 0 6H2M9 5l3 6", "gold", "M9.5 14 14 4h2l-4.5 10Z"),
  go: line("teal", "M7 4C0-1-1 17 7 12V8H5M14.5 9.5a2.5 3.5 0 1 1-5 0 2.5 3.5 0 1 1 5 0"),
  rust: line("orange", "M4 14V2h5a3.25 3.25 0 0 1 0 6.5H4M8 8.5l5 5.5"),
  java: line("rose", "M2 7h9v3a4.5 4 0 0 1-9 0ZM11 8q6-1 2 3h-2M6 1 5 4m4-3L8 4"),
  c: line("blue", "M12 4a5.5 6 0 1 0 0 8"),
  cpp: line("violet", "M6 3a4 5.5 0 1 0 0 10", "blue", "M7 6h1.5v1.25H10v1.5H8.5V10H7V8.75H5.5v-1.5H7ZM12.5 6H14v1.25h1.5v1.5H14V10h-1.5V8.75H11v-1.5h1.5Z"),
  csharp: line("violet", "M7 3a4 5.5 0 1 0 0 10M10 5l-1 6m5-6-1 6M8 7h7m-7 2.5h7"),
  ruby: solid("rose", "M1 6h4l2 8ZM6.5 6h3L8 14Zm4.5 0h4L9 14Z", "pink", "M1 4.5 4 1h8l3 3.5Z"),
  kotlin: solid("violet", "M2 2h3v12H2ZM5 8l6-6h4L9 8Z", "pink", "M5 8h4l6 6h-4Z"),
  vue: solid("green", "M0 2h3l5 8 5-8h3L8 15Z", "teal", "M4.5 2H7l1 2 1-2h2.5L8 8Z"),
  php: line("violet", "M2 13 4 4h2a3 3 0 1 1 0 6H3m7 3 2-10m-1 6q4-3 3 1l-.5 3"),
  swift: solid("orange", "M1 8 15 1l-5 14-2-5 4-6-6 6Z"),
  git: line("orange", "M4 5v6M12 5q0 3-4 3t-4 3M2 3a2 2 0 1 0 4 0 2 2 0 1 0-4 0M2 13a2 2 0 1 0 4 0 2 2 0 1 0-4 0M10 3a2 2 0 1 0 4 0 2 2 0 1 0-4 0"),
  lock: line("gold", "M3 7h10v7H3ZM5 7V4.5a3 3 0 1 1 6 0V7M8 10v1"),
  license: line("slate", "M8 1v13m-3 0h6M3 4h10M3 4 1 9h4ZM13 4l-2 5h4Z"),
};

type Kind = keyof typeof marks | "video";
const extensions: Record<Kind, string> = {
  markdown: "md mdx markdown mdown mkd", text: "txt text rtf rst nfo", pdf: "pdf",
  word: "doc docx docm dotx odt pages", sheet: "xls xlsx xlsm xlsb ods numbers", slides: "ppt pptx pptm ppsx odp key",
  csv: "csv tsv psv", archive: "zip gz tgz tar bz2 xz txz tbz2 zst rar 7z lz4 cab jar war",
  audio: "mp3 wav m4a flac ogg oga opus aac aiff mid midi wma", video: "mp4 m4v mov avi mkv ogv webm mpg mpeg wmv flv m3u8",
  image: "png jpg jpeg gif webp avif bmp heic heif tif tiff ico raw", design: "fig sketch xd psd psb afdesign blend",
  vector: "svg svgz ai eps cdr", font: "ttf otf woff woff2 eot ttc",
  database: "sqlite sqlite3 db db3 sql mdb duckdb parquet", log: "log out trace",
  package: "exe msi msix dmg pkg deb rpm apk ipa appimage iso app snap",
  settings: "conf config cfg ini env properties toml plist editorconfig npmrc nvmrc babelrc prettierrc eslintrc",
  json: "json jsonl jsonc json5 ndjson geojson ipynb", yaml: "yml yaml",
  html: "html htm xml xhtml svelte", css: "css scss sass less",
  csharp: "cs csx", ruby: "rb erb", kotlin: "kt kts", vue: "vue", php: "php phtml", swift: "swift",
  code: "lua dart scala r zig ex exs erl hs pl wasm proto graphql",
  shell: "sh bash zsh fish ps1 bat cmd bashrc zshrc profile", js: "js cjs mjs", ts: "ts cts mts", jsx: "jsx", tsx: "tsx",
  python: "py pyw pyi pyc", go: "go", rust: "rs", java: "java class", c: "c h", cpp: "cpp cc cxx hpp hxx",
  git: "gitignore gitattributes gitmodules gitconfig patch diff", lock: "lock", license: "license",
};
const byExtension = new Map<string, Kind>();
for (const [kind, suffixes] of Object.entries(extensions)) {
  for (const suffix of suffixes.split(" ")) byExtension.set(suffix, kind as Kind);
}

const names = new Map<string, Kind>([
  ["readme", "text"], ["license", "license"], ["licence", "license"], ["copying", "license"],
  ["dockerfile", "package"], ["containerfile", "package"], ["makefile", "shell"], ["justfile", "shell"],
  ["package-lock.json", "lock"], ["pnpm-lock.yaml", "lock"], ["go.mod", "settings"], ["go.sum", "lock"],
]);

const mimeTypes = new Map<string, Kind>([
  ["text/plain", "text"], ["text/markdown", "markdown"], ["application/pdf", "pdf"], ["text/csv", "csv"],
  ["text/tab-separated-values", "csv"], ["application/json", "json"], ["application/yaml", "yaml"],
  ["text/html", "html"], ["text/css", "css"], ["image/svg+xml", "vector"], ["application/zip", "archive"],
  ["application/msword", "word"], ["application/vnd.ms-excel", "sheet"], ["application/vnd.ms-powerpoint", "slides"],
  ["application/vnd.openxmlformats-officedocument.wordprocessingml.document", "word"],
  ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "sheet"],
  ["application/vnd.openxmlformats-officedocument.presentationml.presentation", "slides"],
  ["text/javascript", "js"], ["application/javascript", "js"], ["text/x-python", "python"],
  ["application/gzip", "archive"], ["application/x-tar", "archive"], ["application/x-7z-compressed", "archive"],
  ["application/sql", "database"], ["application/vnd.sqlite3", "database"], ["application/xml", "html"],
  ["audio", "audio"], ["video", "video"], ["image", "image"], ["font", "font"],
]);

function kindOf(name: string, mime: string) {
  const lower = name.toLowerCase();
  if (lower.startsWith(".env.")) return "settings";
  const dot = lower.lastIndexOf(".");
  const known = names.get(lower) ?? (dot < 0 ? undefined : byExtension.get(lower.slice(dot + 1)));
  if (known) return known;
  const type = mime.split(";", 1)[0]!.trim().toLowerCase();
  return mimeTypes.get(type) ?? mimeTypes.get(type.split("/", 1)[0]!);
}

const color = (hue: Hue) => `var(--file-mark-ink, var(--t-file-${hue}))`;

export function FileMark({ name, mime = "" }: { name: string; mime?: string }) {
  const kind = kindOf(name, mime);
  if (!kind) return <FileText />;
  if (kind === "video") return <Video color={color("violet")} />;
  const { hue, path, stroke, accent, detail } = marks[kind];
  return (
    <svg width="1rem" height="1rem" viewBox="0 0 16 16" aria-hidden="true" data-icon={kind} fillRule="evenodd">
      {stroke
        ? <path d={path} stroke={color(hue)} strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" fill="none" />
        : <path d={path} fill={color(hue)} />}
      {accent && <path d={detail} fill={color(accent)} />}
    </svg>
  );
}
