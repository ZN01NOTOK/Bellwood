import type { WorkerMessageMeta } from "../../shared/domain.ts";
import { reportContent, unwrapWorkerReportText } from "../../shared/worker.ts";
import type { WorkerDbRow } from "./rows.ts";

export const reportRows = "kind='worker' AND json_valid(meta) AND json_extract(meta,'$.event')='report'";

export function readReport(worker: Pick<WorkerDbRow, "id" | "title">, text: string, meta: WorkerMessageMeta, isOrdinary: boolean) {
  const ordinary = !meta.reviewFact && isOrdinary;
  const natural = ordinary && meta.status === "unformatted";
  const body = natural ? reportContent(worker, text) : unwrapWorkerReportText(worker, text);
  return { ordinary, natural, body };
}
