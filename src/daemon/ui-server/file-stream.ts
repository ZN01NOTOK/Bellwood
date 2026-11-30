import { isImageMime } from "../../shared/index.ts";
import type { FileHandle } from "node:fs/promises";
import type { FastifyReply, FastifyRequest } from "fastify";
import { fail } from "./http.ts";

type ParsedByteRange = { start: number; end: number } | null | "unsatisfiable";

export interface SafeFileStreamDescriptor {
  name: string;
  mime: string;
  size: number;
  etag?: string;
  cacheControl?: string;
  maxUnrangedBytes?: number;
  handle: FileHandle;
  release?: () => void;
}

export function parseByteRange(header: string | undefined, size: number): ParsedByteRange {
  const match = header === undefined ? null : /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (match === null || (match[1] === "" && match[2] === "")) return null;
  if (match[1] === "") {
    const suffix = Number(match[2]);
    if (suffix === 0 || size === 0) return "unsatisfiable";
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(match[1]);
  // RFC 9110 says an inverted range is invalid and must be ignored.
  if (match[2] !== "" && Number(match[2]) < start) return null;
  if (start >= size) return "unsatisfiable";
  return { start, end: match[2] === "" ? size - 1 : Math.min(Number(match[2]), size - 1) };
}

/** Stored files are untrusted; the sandbox CSP prevents them from executing as pages even when opened directly. */
const STORED_FILE_CSP = "sandbox; default-src 'none'";
const SVG_MIME = "image/svg+xml";
/** SVG needs inline styles or it renders black under default-src 'none'; scripts stay blocked by sandbox and default-src. */
const SVG_CSP = `${STORED_FILE_CSP}; style-src 'unsafe-inline'`;

export const wantsPreview = (req: FastifyRequest) => (req.query as { inline?: unknown }).inline === "1";
/** HTML previews run scripts in an opaque origin (no allow-same-origin), so they get no cookies and fail the Origin check. */
const HTML_PREVIEW_CSP = "sandbox allow-scripts";

export function contentSecurityPolicyFor(mime: string, preview: boolean): string {
  return mime === SVG_MIME ? SVG_CSP : preview && mime === "text/html" ? HTML_PREVIEW_CSP : STORED_FILE_CSP;
}

export function sendSafeFileStream(req: FastifyRequest, reply: FastifyReply, file: SafeFileStreamDescriptor) {
  req.headers["x-no-compression"] = "1";
  const preview = wantsPreview(req);
  const inline = isImageMime(file.mime) || (preview && (file.mime === "application/pdf" || file.mime === "text/html"));
  // Without an explicit charset, Chinese pages render as Latin-1 mojibake.
  const contentType = preview && file.mime === "text/html" ? `${file.mime}; charset=utf-8` : file.mime;
  const csp = contentSecurityPolicyFor(file.mime, preview);
  reply
    .header("content-type", contentType)
    .header("content-disposition", `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(file.name)}`)
    .header("x-content-type-options", "nosniff")
    .header("content-security-policy", csp)
    .header("cache-control", file.cacheControl ?? "private, no-store")
    .header("accept-ranges", "bytes");
  if (file.etag) reply.header("etag", file.etag);
  const ifRange = req.headers["if-range"];
  const range = !ifRange || ifRange === file.etag ? parseByteRange(req.headers.range, file.size) : null;
  if (range === "unsatisfiable" || (range === null && file.maxUnrangedBytes !== undefined && file.size > file.maxUnrangedBytes)) {
    void file.handle.close().finally(file.release);
    if (range === "unsatisfiable") return reply.code(416).header("content-range", `bytes */${file.size}`).send();
    return fail(reply.type("application/json"), "too_large");
  }
  if (file.size === 0 || req.method === "HEAD") {
    void file.handle.close().finally(file.release);
    if (range !== null) reply.code(206).header("content-range", `bytes ${range.start}-${range.end}/${file.size}`);
    return reply.header("content-length", range === null ? file.size : range.end - range.start + 1).send();
  }
  // Limit the stream to its original size even when a log keeps growing.
  const stream = file.handle.createReadStream(range ?? { start: 0, end: file.size - 1 });
  if (file.release) stream.once("close", file.release);
  reply.raw.once("close", () => stream.destroy());
  if (range === null) return reply.header("content-length", file.size).send(stream);
  return reply.code(206)
    .header("content-range", `bytes ${range.start}-${range.end}/${file.size}`)
    .header("content-length", range.end - range.start + 1)
    .send(stream);
}
