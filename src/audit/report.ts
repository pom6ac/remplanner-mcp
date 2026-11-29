// Текстовый отчёт аудита (Markdown). Чистая функция над AuditReport.
import type { AuditReport, AuditResult, AuditSection, Criterion, Quantity } from "./types.ts";

const SECTION_TITLE: Record<AuditSection, string> = {
  geometry: "Геометрия (вычисление по модели и записям)",
  manual: "Ручная сверка (обмер, документ)",
  engineer: "Инженеру (решение не выносится аудитом)",
};

function q(v: Quantity | null): string {
  if (!v) return "—";
  return `${v.value} ${v.unit === "mm" ? "мм" : v.unit}`;
}

function c(v: Criterion | null): string {
  if (!v) return "—";
  return `${v.op} ${v.value} ${v.unit === "mm" ? "мм" : v.unit}`;
}

function cell(s: string): string {
  return s.replace(/\|/g, "\\|").replace(/\n/g, " ");
}

function line(r: AuditResult, scenarioLabel: Map<string, string>): string {
  const sc = r.scenario === null ? "все" : scenarioLabel.get(r.scenario) ?? r.scenario;
  const needs = r.needs.length > 0 ? ` **Нужно:** ${r.needs.join("; ")}.` : "";
  return `| ${cell(sc)} | ${cell(r.check)} | ${r.status} (${r.skill_status}) | ${cell(r.objects.join(", ") || "—")} | ${q(r.fact)} | ${cell(c(r.criterion))} | ${cell(r.sources.join(", ") || "—")} | ${cell(r.explanation + needs)} |`;
}

export function renderAuditMarkdown(report: AuditReport): string {
  const labels = new Map(report.scenarios.map((s) => [s.id, s.label]));
  const out: string[] = [];
  out.push("# Аудит планировки (только чтение)");
  out.push("");
  out.push(`Запись обмеров: \`${report.survey}\`. Единицы: модель — см, отчёт — мм. Сценарии: ${report.scenarios.map((s) => `\`${s.id}\` — ${s.label}`).join("; ")}.`);
  out.push(`Кухня: ${report.rooms.kitchen.join(", ") || "не определена"}; санузел: ${report.rooms.bathroom.join(", ") || "не определён"}.`);
  out.push("");
  out.push("Статусы: pass — прошло, conflict — нарушение, unknown — нет данных, not_applicable — не применимо (модель статусов скила remont-normy). Отчёт не является проектом, инженерным заключением или допуском к монтажу.");
  out.push("");
  out.push("## Инвентаризация (модельные размеры, не обмер)");
  out.push("");
  out.push("| Комната | Роль | site_id | Имя | Ш×Г, мм | Подключения |");
  out.push("|---|---|---|---|---|---|");
  for (const i of report.inventory) {
    const pipes = i.pipes && i.pipes.length > 0 ? i.pipes.map((p) => `${p.site_id} ${p.type}`).join(", ") : "—";
    out.push(`| ${i.room ?? "—"} | ${i.role} | ${i.site_id} | ${i.name} | ${i.width_mm}×${i.depth_mm} | ${pipes} |`);
  }
  for (const section of ["geometry", "manual", "engineer"] as AuditSection[]) {
    const rows = report.results.filter((r) => r.section === section);
    if (rows.length === 0) continue;
    out.push("");
    out.push(`## ${SECTION_TITLE[section]}`);
    out.push("");
    out.push("| Сценарий | Проверка | Статус | Объекты | Факт | Критерий | Источники | Объяснение |");
    out.push("|---|---|---|---|---|---|---|---|");
    for (const r of rows) out.push(line(r, labels));
  }
  const diff = report.comparison.filter((r) => r.differs);
  out.push("");
  out.push("## Сравнение сценариев (только различающиеся)");
  out.push("");
  if (diff.length === 0) {
    out.push("Результаты сценариев совпадают.");
  } else {
    out.push(`| Проверка | ${report.scenarios.map((s) => cell(s.label)).join(" | ")} |`);
    out.push(`|---|${report.scenarios.map(() => "---").join("|")}|`);
    for (const r of diff) {
      out.push(`| ${cell(r.check)} | ${report.scenarios.map((s) => r.statuses[s.id] ?? "нет проверки").join(" | ")} |`);
    }
  }
  out.push("");
  return out.join("\n");
}
