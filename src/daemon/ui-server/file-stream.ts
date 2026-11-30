// Invariant: every streamed stored or project file carries nosniff, a format-appropriate sandbox CSP, and RFC 9110 Range handling.
import type { FileHandle } from "node:fs/promises";
import type { FastifyReply, FastifyRequest } from "fastify";

export type ParsedByteRange = { start: number; end: number } | null | "unsatisfiable";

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

/**
 * Precondition: size is a non-negative file byte length and header is a raw HTTP Range header value.
 * Postcondition: returns an inclusive byte interval, null when absent or syntactically ignored per RFC 9110, or "unsatisfiable" for 416.
 */
export function parseByteRange(_header: string | undefined, _size: number): ParsedByteRange {
  throw new Error("Not implemented");
}

/**
 * Precondition: mime is the resolved response MIME type and preview indicates `?inline=1` preview intent.
 * Postcondition: returns SVG_CSP for SVG, HTML_PREVIEW_CSP for inline HTML previews, and strict default sandbox CSP for all other types.
 */
export function contentSecurityPolicyFor(_mime: string, _preview: boolean): string {
  throw new Error("Not implemented");
}

/**
 * Precondition: descriptor.handle is an already-validated regular file handle owned by the caller until stream settlement.
 * Postcondition: streams the requested full or partial byte range with nosniff and sandbox CSP, returning 413 if an un-ranged file exceeds maxUnrangedBytes, and always closes handle and calls release on completion or error.
 */
export function sendSafeFileStream(
  _req: FastifyRequest,
  _reply: FastifyReply,
  _descriptor: SafeFileStreamDescriptor,
): FastifyReply {
  throw new Error("Not implemented");
}
