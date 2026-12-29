import { parentPort } from "node:worker_threads";
import { ranker, type Request } from "./search-rank.ts";

const index = ranker();
parentPort!.on("message", (request: Request) => {
  parentPort!.postMessage(index.run(request));
});
