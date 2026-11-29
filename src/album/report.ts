// Текстовый отчёт проверки альбома (Markdown). Чистая функция над AlbumCheckReport.
import type { AlbumCheckReport, AttributeRow, SheetRow } from "./types.ts";

function cell(s: string): string {
  return s.replace(/\|/g, "\\|").replace(/\n/g, " ");
}

function status(r: SheetRow | AttributeRow | { status: string }): string {
  return r.status;
}

export function renderAlbumCheckMarkdown(report: AlbumCheckReport): string {
  const out: string[] = [];
  out.push("# Проверка комплектности PDF-альбома (только чтение)");
  out.push("");
  out.push(`Файл: \`${report.file.path}\` — ${report.file.size_bytes} байт, PDF ${report.file.pdf_version}, страниц: ${report.file.pages}, изменён ${report.file.modified_at}.`);
  out.push(`sha256: \`${report.file.sha256}\`.`);
  out.push("");
  out.push(`База чек-листа — компактная модель: ${Object.entries(report.model_basis).map(([k, v]) => `${k}: ${v}`).join(", ")} (единицы модели — см, отчёт — счётчики).`);
  out.push("");
  out.push("Статусы (модель скила remont-normy): pass — прошло, conflict — нарушение, unknown — нет данных, not_applicable — не применимо. Проверка по тексту PDF: заголовки/штамп, отрисованные кривыми, текстом не находятся — такие пункты возвращают unknown, а не ложный вердикт. Отчёт не является проектом или инженерным заключением.");
  out.push("");
  out.push("## Состав листов");
  out.push("");
  out.push("| Лист | Нужен | Найден | Стр. | Статус | Основание |");
  out.push("|---|---|---|---|---|---|");
  for (const r of report.sheets) {
    const present = r.present === true ? "да" : r.present === false ? "нет" : "?";
    out.push(`| ${cell(r.title)} | ${r.applicable} | ${present} | ${r.pages.join(", ") || "—"} | ${status(r)} | ${cell(r.basis)} |`);
  }
  out.push("");
  for (const r of report.sheets) {
    if (r.status === "pass" && r.applicable === "yes") continue;
    out.push(`- **${r.title}** — ${r.status}: ${r.explanation}`);
  }
  out.push("");
  out.push("## Атрибуты листов");
  out.push("");
  out.push("| Стр. | Лист | Проверка | Статус | Факт | Критерий | Пояснение |");
  out.push("|---|---|---|---|---|---|---|");
  for (const r of report.attributes) {
    const needs = r.needs.length > 0 ? ` **Нужно:** ${r.needs.join("; ")}.` : "";
    out.push(`| ${r.page ?? "—"} | ${cell(r.sheet ?? "—")} | ${cell(r.check)} | ${r.status} | ${cell(r.fact ?? "—")} | ${cell(r.criterion)} | ${cell(r.explanation + needs)} |`);
  }
  out.push("");
  out.push("## Чего в альбоме remplanner нет — дополнить вручную");
  out.push("");
  out.push("| Проверка | Статус | Факт | Пояснение |");
  out.push("|---|---|---|---|");
  for (const r of report.manual) {
    out.push(`| ${cell(r.check)} | ${r.status} | ${cell(r.fact ?? "—")} | ${cell(r.explanation)} **Нужно:** ${cell(r.needs.join("; "))}. |`);
  }
  out.push("");
  out.push("## Ревизия страниц");
  out.push("");
  out.push("| Стр. | Тип | Заголовок | № листа | Кусков текста |");
  out.push("|---|---|---|---|---|");
  for (const p of report.pages) {
    out.push(`| ${p.page} | ${p.kind} | ${cell(p.title ?? "—")} | ${p.sheet_number ?? "—"} | ${p.text_pieces} |`);
  }
  return out.join("\n");
}
