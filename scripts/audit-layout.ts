// Аудит планировки только для чтения (этап 451, P0) — офлайн CLI.
// Читает локальные файлы, в сеть и на сайт не обращается, модель не меняет.
//
//   node scripts/audit-layout.ts --plan <файл.plan> --survey <обмеры.json> --profiles <сценарии.json> [--format md|json]
//
// .plan — сырая модель редактора (см), как пишет project_export_plan
// ({model: …} или сама модель); проверяется той же Zod-схемой, что и
// project_import_plan (parseModelImport). survey — SurveyRecord (мм),
// profiles — массив ScenarioProfile или {scenarios: [...]}. Типы — src/audit/types.ts.
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { auditLayout, renderAuditMarkdown, type ScenarioProfile, type SurveyRecord } from "../src/audit/index.ts";
import { parseModelImport } from "../src/model/import-schema.ts";

function readJson(path: string, what: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    throw new Error(`${what}: не удалось прочитать JSON (${(e as Error).message.split("\n")[0]})`);
  }
}

/** Модель из содержимого .plan: конверт {model} или сама модель, проверка схемой импорта. */
export function modelFromPlan(raw: unknown): unknown {
  const root = raw !== null && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
  if (!root) throw new Error(".plan: ожидается JSON-объект модели");
  return parseModelImport(root["model"] ?? root);
}

function main(): void {
  const { values } = parseArgs({
    options: {
      plan: { type: "string" },
      survey: { type: "string" },
      profiles: { type: "string" },
      format: { type: "string", default: "md" },
    },
  });
  if (!values.plan || !values.survey || !values.profiles) {
    process.stderr.write("usage: node scripts/audit-layout.ts --plan <файл.plan> --survey <обмеры.json> --profiles <сценарии.json> [--format md|json]\n");
    process.exit(2);
  }
  const model = modelFromPlan(readJson(values.plan, ".plan"));
  const survey = readJson(values.survey, "survey") as SurveyRecord;
  const prof = readJson(values.profiles, "profiles") as ScenarioProfile[] | { scenarios: ScenarioProfile[] };
  const scenarios = Array.isArray(prof) ? prof : prof.scenarios;
  const report = auditLayout({ model, survey, scenarios });
  process.stdout.write(values.format === "json" ? JSON.stringify(report, null, 2) + "\n" : renderAuditMarkdown(report));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
