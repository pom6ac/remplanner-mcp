// Проверка комплектности PDF-альбома (этап 470, P2) — офлайн CLI.
// Читает локальные файлы, в сеть и на сайт не обращается, модель не меняет.
//
//   node scripts/album-check.ts --pdf <файл.pdf> --model <файл.plan> [--format md|json]
//
// pdf — готовый PDF-альбом (например, из exports project_export_pdf);
// model — сырая модель редактора (см), как пишет project_export_plan
// ({model: …} или сама модель); проверяется схемой project_import_plan
// (parseModelImport). По модели строится чек-лист применимости листов.
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { parseArgs } from "node:util";
import { checkAlbum, renderAlbumCheckMarkdown } from "../src/album/index.ts";
import { readAlbumFile } from "../src/album/file.ts";
import { extractPdfText } from "../src/album/pdf.ts";
import { auditModelInput } from "../src/audit/model-input.ts";
import { compactModel } from "../src/model/compact.ts";

function main(): void {
  const { values } = parseArgs({
    options: {
      pdf: { type: "string" },
      model: { type: "string" },
      format: { type: "string", default: "md" },
    },
  });
  if (!values.pdf || !values.model) {
    process.stderr.write("usage: node scripts/album-check.ts --pdf <файл.pdf> --model <файл.plan> [--format md|json]\n");
    process.exit(2);
  }
  const modelRaw: unknown = JSON.parse(readFileSync(values.model, "utf8"));
  const model = auditModelInput(modelRaw);
  const { buf, revision } = readAlbumFile(values.pdf, basename(values.pdf));
  const pdf = extractPdfText(buf);
  const report = checkAlbum(pdf, compactModel(model), { ...revision, path: basename(values.pdf) });
  if (values.format === "json") {
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  } else {
    process.stdout.write(renderAlbumCheckMarkdown(report) + "\n");
  }
}

try {
  main();
} catch (e) {
  process.stderr.write(`ошибка: ${(e as Error).message}\n`);
  process.exit(1);
}
