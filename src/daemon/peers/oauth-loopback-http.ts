import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { PROVIDER_AUTH_INPUT_MAX_CHARS } from "../../shared/index.ts";
import {
  validateLoopbackCallbackUrl,
  type LoopbackCallbackTarget,
} from "../../vendors/_common/setup/loopback-callback.ts";

const BRIDGE_REQUEST_TIMEOUT_MS = 15_000;
const BRIDGE_HEADERS_TIMEOUT_MS = 10_000;
const BRIDGE_KEEP_ALIVE_TIMEOUT_MS = 1_000;
const IPV6_UNAVAILABLE_CODES = new Set(["EADDRNOTAVAIL", "EAFNOSUPPORT", "EPROTONOSUPPORT", "EINVAL"]);
const BRIDGE_CSP = "default-src 'none'; style-src 'unsafe-inline'";

export interface VerifiedLoopbackTarget extends LoopbackCallbackTarget {
  readonly expectedState: string;
}

export type RemoteOAuthListenHost = (
  host: "127.0.0.1" | "::1",
  port: number,
  onRequest: (req: IncomingMessage, res: ServerResponse) => void,
) => Promise<{ server: Server } | { errorCode: string | undefined }>;

export function renderCallbackHtml(ok: boolean): string {
  const title = ok ? "Sign-in complete" : "Sign-in could not be completed";
  const body = ok
    ? "You can close this tab and return to Bellwood."
    : "Return to Bellwood to try again or paste the callback URL.";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>${title}</title>
<style>
:root{color-scheme:light dark}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;background:#f7f7f8;color:#111827}
main{width:100%;max-width:400px;padding:24px;border-radius:12px;background:#ffffff;border:1px solid #e5e7eb}
h1{margin:0 0 8px;font-size:18px;line-height:1.35;font-weight:600}
p{margin:0;font-size:14px;line-height:1.5;color:#4b5563}
@media(prefers-color-scheme:dark){body{background:#0f1115;color:#f3f4f6}main{background:#171a21;border-color:#262b36}p{color:#9ca3af}}
</style>
</head>
<body><main><h1>${title}</h1><p>${body}</p></main></body>
</html>`;
}

export function sendBridgeResponse(
  res: ServerResponse,
  status: number,
  contentType: string | null,
  body?: string,
  extraHeaders?: Record<string, string>,
): void {
  if (res.writableEnded || res.destroyed) return;
  const headers: Record<string, string> = {
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "content-security-policy": BRIDGE_CSP,
    connection: "close",
    ...extraHeaders,
  };
  if (contentType !== null) headers["content-type"] = contentType;
  res.writeHead(status, headers);
  res.end(body);
}

function isLoopbackRemoteAddress(addr: string | undefined): boolean {
  if (addr === undefined) return false;
  return addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
}

function isAllowedHostHeader(hostHeader: string | undefined, target: LoopbackCallbackTarget): boolean {
  if (typeof hostHeader !== "string") return false;
  const lower = hostHeader.trim().toLowerCase();
  if (lower === `127.0.0.1:${target.port}`) return true;
  if (target.hostname === "localhost") {
    return lower === `localhost:${target.port}` || lower === `[::1]:${target.port}`;
  }
  return false;
}

type IncomingCheck =
  | { readonly kind: "favicon" }
  | { readonly kind: "reject"; readonly status: number; readonly extraHeaders?: Record<string, string> }
  | { readonly kind: "valid"; readonly callbackUrl: string };

export function inspectIncomingRequest(req: IncomingMessage, target: VerifiedLoopbackTarget): IncomingCheck {
  if (req.method !== "GET") return { kind: "reject", status: 405, extraHeaders: { allow: "GET" } };
  if (!isLoopbackRemoteAddress(req.socket.remoteAddress)) return { kind: "reject", status: 403 };
  if (!isAllowedHostHeader(req.headers.host, target)) return { kind: "reject", status: 403 };
  const rawUrl = req.url ?? "";
  if (!rawUrl.startsWith("/") || rawUrl.length > PROVIDER_AUTH_INPUT_MAX_CHARS || /[\r\n\0]/u.test(rawUrl)) {
    return { kind: "reject", status: 400 };
  }
  const rawPath = rawUrl.split("?", 1)[0] ?? "";
  if (rawPath === "/favicon.ico" && target.pathname !== "/favicon.ico") {
    return { kind: "favicon" };
  }
  if (rawPath !== target.pathname) {
    return { kind: "reject", status: 404 };
  }
  const candidate = `http://${target.hostname}:${target.port}${rawUrl}`;
  const validation = validateLoopbackCallbackUrl(candidate, target);
  if (!validation.ok) return { kind: "reject", status: 400 };
  const codes = validation.url.searchParams.getAll("code");
  if (codes.length !== 1 || codes[0]!.trim() === "") {
    return { kind: "reject", status: 400 };
  }
  return {
    kind: "valid",
    callbackUrl: `http://${target.hostname}:${target.port}${target.pathname}${validation.url.search}`,
  };
}

export function listenLoopbackHost(
  host: "127.0.0.1" | "::1",
  port: number,
  onRequest: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ server: Server } | { errorCode: string | undefined }> {
  return new Promise((resolve) => {
    const server = createServer(onRequest);
    server.requestTimeout = BRIDGE_REQUEST_TIMEOUT_MS;
    server.headersTimeout = BRIDGE_HEADERS_TIMEOUT_MS;
    server.keepAliveTimeout = BRIDGE_KEEP_ALIVE_TIMEOUT_MS;
    const onError = (err: NodeJS.ErrnoException) => {
      server.removeListener("listening", onListening);
      server.close();
      resolve({ errorCode: err.code });
    };
    const onListening = () => {
      server.removeListener("error", onError);
      server.on("error", () => {});
      resolve({ server });
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(host === "::1" ? { host, port, ipv6Only: true } : { host, port });
  });
}

export function closeServer(server: Server, forceConnections: boolean): Promise<void> {
  return new Promise((resolve) => {
    if (!server.listening) {
      if (forceConnections) server.closeAllConnections?.();
      resolve();
      return;
    }
    server.close(() => resolve());
    if (forceConnections) server.closeAllConnections?.();
    else server.closeIdleConnections?.();
  });
}

export async function bindLoopbackServers(
  target: LoopbackCallbackTarget,
  onRequest: (req: IncomingMessage, res: ServerResponse) => void,
  listenHost: RemoteOAuthListenHost,
): Promise<Server[] | null> {
  const ipv4 = await listenHost("127.0.0.1", target.port, onRequest);
  if (!("server" in ipv4)) return null;
  if (target.hostname !== "localhost") return [ipv4.server];

  const ipv6 = await listenHost("::1", target.port, onRequest);
  if ("server" in ipv6) return [ipv4.server, ipv6.server];
  if (ipv6.errorCode !== undefined && IPV6_UNAVAILABLE_CODES.has(ipv6.errorCode)) {
    return [ipv4.server];
  }
  // Roll back IPv4 when another local process owns ::1 on the same port, avoiding partial localhost hijacking.
  await closeServer(ipv4.server, true);
  return null;
}
