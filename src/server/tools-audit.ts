// Аудит планировки (этап 458, ревью 455 №6): тонкий read-only MCP-инструмент.
// Контракт — «Минимальный контракт MCP» ревью 455: audit_layout({model, survey,
// scenarios}) → AuditReport. Сырая модель (см) и данные обмеров/профилей (мм)
// передаются в аргументах; модель проверяется схемой импорта, обмеры и профили —
// общим валидатором модуля (src/audit/validate.ts). Вызов не требует путей к
// файлам, сессии, редактора, сети и рабочей копии: обработчик — чистая функция
// auditLayout. Аннотации readOnlyHint/openWorldHint — без записи и внешних
// обращений. CLI scripts/audit-layout.ts остаётся для локальных файлов.
import { z } from "zod";
import { ok, tool } from "./toolkit.ts";
import { auditLayout, type AuditInput } from "../audit/index.ts";
import { auditModelInput } from "../audit/model-input.ts";

export function auditTools() {
  return {
    audit_layout: tool(
      "Аудит планировки только для чтения (кухня и санузел): сопоставляет сырую модель (см), запись " +
        "подтверждённых обмеров (мм) и профили сценариев (мм), возвращает проверяемые результаты " +
        "pass/conflict/unknown/not_applicable с объектами, фактом и критерием в мм, источниками, " +
        "объяснением и списком «что замерить». Модель не меняет, на сайт и в редактор не ходит, " +
        "сессия не нужна. Порогов по умолчанию нет: порог не задан — unknown. Нормы и модель статусов — " +
        "ресурс remplanner://skills/remont-normy/SKILL.md.",
      {
        model: z.looseObject({}).describe("Сырая модель редактора (см), как в .plan / project_export_plan, или конверт {model: …}"),
        survey: z.looseObject({}).describe("SurveyRecord (мм): {id, entries[], roles?, rooms?, tolerance_mm?}; у записей — id, source, date (YYYY-MM-DD), element и поля по kind"),
        scenarios: z.array(z.looseObject({})).describe("Профили сценариев (мм): [{id, label, basis?, kitchen?: {min_passage_mm, chair_pullout_mm, chair_sides, open_doors, dimension_tolerance_mm}}]"),
      },
      async (args) => {
        const model = auditModelInput(args["model"]);
        const report = auditLayout({
          model,
          survey: args["survey"] as AuditInput["survey"],
          scenarios: args["scenarios"] as AuditInput["scenarios"],
        });
        return ok(report);
      },
      { readOnlyHint: true, openWorldHint: false },
    ),
  };
}
