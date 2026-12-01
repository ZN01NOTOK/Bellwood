import type { QuotaResponse } from "../../shared/index.ts";
import type { VendorQuotaQuery } from "../daemon-types.ts";
import { CodexRpcError, queryCodexAppServer } from "./catalog.ts";
import { parseCodexRateLimits } from "./protocol.ts";

export async function queryCodexQuota({ path, ...options }: VendorQuotaQuery): Promise<QuotaResponse | null> {
  try {
    const [result] = await queryCodexAppServer({ ...options, codexPath: path }, [{ method: "account/rateLimits/read", params: {} }]);
    const info = parseCodexRateLimits(result);
    return { groups: info === null ? [] : [{ vendor: "codex", id: "codex", windows: info.windows }] };
  } catch (err) {
    if (err instanceof CodexRpcError && /^(chatgpt|codex account) authentication required to read rate limits$/.test(err.rpcMessage)) return null;
    throw err;
  }
}
