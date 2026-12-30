import { parentPort } from "node:worker_threads";
import { ranker, type Request } from "./search-rank.ts";

const index = ranker();
parentPort!.on("message", (request: Request | { forget: string[] }) => {
  // A cleanup reply would be mistaken for the next search response on this port.
  if ("forget" in request) return index.forget(request.forget);
  parentPort!.postMessage(index.run(request));
});
