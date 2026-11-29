// Исполнитель разбора PDF в отдельном потоке (этап 481, ревью 479 №1): разбор —
// синхронные inflate/поиск токена/внутренние циклы, которые нельзя прервать
// изнутри, поэтому жёсткий дедлайн обеспечивает ВНЕШНИЙ исполнитель: воркер
// разбирает файл, вызывающая сторона при истечении дедлайна завершает его
// (terminate) и возвращает отказ. Офлайн: только node:worker_threads и парсер.
import { parentPort, workerData } from "node:worker_threads";
import { extractPdfText, type PdfParseLimits, type PdfText } from "./pdf.ts";

type WorkerTask = { buf: Buffer; limits: PdfParseLimits };
type WorkerResult =
  | { ok: true; pdf: PdfText }
  | { ok: false; errorName: string; errorMessage: string };

const task = workerData as WorkerTask;
try {
  // structured clone отдаёт Uint8Array — парсеру нужен Buffer (latin1-чтение)
  const pdf = extractPdfText(Buffer.from(task.buf), task.limits);
  parentPort!.postMessage({ ok: true, pdf } satisfies WorkerResult);
} catch (e) {
  parentPort!.postMessage({
    ok: false,
    errorName: (e as Error)?.name ?? "Error",
    errorMessage: (e as Error)?.message ?? String(e),
  } satisfies WorkerResult);
}
