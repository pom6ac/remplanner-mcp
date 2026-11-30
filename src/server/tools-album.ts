// Проверка комплектности готового PDF-альбома (этап 470, P2): тонкий read-only
// MCP-инструмент по образцу audit_layout (этап 458). album_check({path, model}):
// путь — PDF внутри каталога экспорта exports (та же политика корня, что у
// project_export_pdf, src/paths-root.ts), модель — сырая модель редактора (см),
// по которой строится чек-лист применимости листов. Инструмент проверяет файл,
// а не наличие кнопки экспорта: состав листов, обязательные атрибуты листов
// (штамп/номер, легенда, размеры), отдельный список «в альбоме remplanner нет —
// дополнить вручную» и ревизию файла. Читает только локальный файл; на сайт, в
// редактор и в модель не ходит. Граница корня — resolveRootedPath с create:
// false (ревью 474 №2): чтение ничего не создаёт и не меняет права каталогов
// состояния; отсутствующий файл/каталог — понятная ошибка, а не mkdir.
import { z } from "zod";
import { join } from "node:path";
import { EXPORTS_DIR } from "../config.ts";
import { compactModel } from "../model/compact.ts";
import { auditModelInput } from "../audit/model-input.ts";
import { checkAlbum } from "../album/check.ts";
import { readAlbumFile } from "../album/file.ts";
import { extractPdfTextInterruptible } from "../album/pdf.ts";
import { assertRootedDirStillInside, resolveRootedPath } from "../paths-root.ts";
import { ok, tool } from "./toolkit.ts";

export function albumTools() {
  return {
    album_check: tool(
      "Проверка комплектности ГОТОВОГО PDF-альбома (read-only): состав листов по заголовкам страниц " +
        "против чек-листа применимости, построенного по модели; обязательные атрибуты листов — штамп/номер, " +
        "легенда, размерные подписи на плане обмера/монтажа; отдельным списком — разделы, которых в альбоме " +
        "remplanner нет вовсе (узлы, спецификации/ведомости, открытые вопросы, ревизия комплекта, контрольный " +
        "обмер и приёмка скрытых работ) со статусом unknown «дополнить вручную», без генерации. Возвращает " +
        "статусы pass/conflict/unknown/not_applicable (модель статусов скила remont-normy) с фактом, критерием, " +
        "источником и объяснением, а также ревизию файла (sha256, дата, число страниц). Проверка по тексту PDF: " +
        "заголовки и штампы, отрисованные кривыми, текстом не находятся — такие пункты возвращают unknown, а не " +
        "ложный вердикт. Модель не " +
        "меняет, на сайт не ходит, сессия не нужна.",
      {
        path: z.string().describe("Путь PDF-альбома относительно каталога exports, как отдал project_export_pdf (расширение .pdf)"),
        model: z.looseObject({}).describe("Сырая модель редактора (см), как в .plan / project_export_plan, или конверт {model: …} — по ней строится чек-лист применимости листов"),
      },
      async (args) => {
        // ревью 474 №2: read-only инструмент — без создания exports и chmod
        // (create: false): отсутствующий файл/каталог даёт ошибку, а не побочный эффект
        const resolved = resolveRootedPath(String(args["path"]), EXPORTS_DIR, { ext: ".pdf", label: "exports", create: false });
        assertRootedDirStillInside(resolved, "exports");
        const model = auditModelInput(args["model"]);
        // путь строится от realpath корня: absolute сохраняет префикс пользователя
        // (например, /var → /private/var), а граница проверяется от realRoot
        const { buf, revision } = readAlbumFile(join(resolved.realRoot, resolved.relative), resolved.relative, { rootDir: resolved.realRoot });
        // ревью 479 №1: разбор с жёстким дедлайном (прерываемый исполнитель) —
        // синхронные inflate/циклы парсера не блокируют сервер дольше лимита
        const pdf = await extractPdfTextInterruptible(buf);
        const report = checkAlbum(pdf, compactModel(model), { ...revision, path: resolved.relative });
        return ok(report);
      },
      { readOnlyHint: true, openWorldHint: false },
    ),
  };
}
