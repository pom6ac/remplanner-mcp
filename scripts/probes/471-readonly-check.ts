// 471 (исправление ревью 469): живая контрольная проба — ТОЛЬКО GET, ОДИН
// прогон. Цели: (а) сверка контрольного READONLY-объекта (СТОП-правило 471:
// расхождение plan_id/save_id с ожиданием → прекратить и доложить);
// (б) агрегаты страницы /planner/ по белому списку (468-html-summary).
// Объекты и plan_id — только из env (конвенция отчёта 257):
//   REMPLANNER_READONLY_OBJECT_ID / REMPLANNER_READONLY_PLAN_ID /
//   REMPLANNER_READONLY_EXPECT_SAVE_ID — save_id из пробы 468 (43).
// Лог: .orca-reports/tmp/471-1.log. Ключ сессии и тела ответов наружу не идут:
// stdout и файл пишут одни и те же строки белого списка.
import { mkdirSync, writeFileSync, appendFileSync } from "node:fs";
import { loadSession } from "../../src/session.ts";
import { STATE_PATH } from "../../src/config.ts";
import { httpRequestJson, httpRequestRaw } from "../../src/http.ts";
import { parseLoadResponse } from "../../src/api.ts";
import { summarizePlannerHtml, formatPlannerHtmlSummary } from "./468-html-summary.ts";

const RO_OBJECT = process.env["REMPLANNER_READONLY_OBJECT_ID"] ?? "";
const RO_PLAN = process.env["REMPLANNER_READONLY_PLAN_ID"] ?? "";
const RO_EXPECT_SAVE = process.env["REMPLANNER_READONLY_EXPECT_SAVE_ID"] ?? "";
if (!RO_OBJECT || !RO_PLAN) { console.error("нужны REMPLANNER_READONLY_OBJECT_ID и REMPLANNER_READONLY_PLAN_ID"); process.exit(1); }

const WATCHDOG = setTimeout(() => {
  console.error("TIMEOUT: watchdog 3 минуты истёк");
  process.exit(90);
}, 3 * 60_000);
WATCHDOG.unref();

mkdirSync(".orca-reports/tmp", { recursive: true });
const LOG = ".orca-reports/tmp/471-1.log";
const log = (s: string): void => {
  appendFileSync(LOG, s + "\n");
  console.log(s);
};
writeFileSync(LOG, `# 471 probe 1 ${new Date().toISOString()} GET-only\n`);

const session = loadSession(STATE_PATH);
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

// --- 1) контрольный объект: ОДИН GET с plan_id из env (СТОП-правило) ---
const ro = await httpRequestJson<Record<string, unknown>>({
  path: `/setup/api/planner/?object_id=${RO_OBJECT}&plan_id=${RO_PLAN}`,
  session,
});
const parsed = parseLoadResponse(ro as never);
log(`readonly: plan_id=${parsed.plan_id} save_id=${parsed.save_id} data_bytes=${(ro["data"] as string | undefined)?.length ?? 0} match=${parsed.plan_id === RO_PLAN}`);
let stop = false;
if (parsed.plan_id !== RO_PLAN) {
  log(`СТОП: plan_id ответа ${parsed.plan_id} ≠ ожидаемого ${RO_PLAN}`);
  stop = true;
}
if (RO_EXPECT_SAVE && parsed.save_id !== RO_EXPECT_SAVE) {
  log(`СТОП: save_id ${parsed.save_id} ≠ ожидаемого из 468 (${RO_EXPECT_SAVE})`);
  stop = true;
}
await sleep(2500);

// --- 2) страница /planner/ (GET): агрегаты по белому списку ---
const page = await httpRequestRaw({
  path: `/planner/?object_id=${RO_OBJECT}&plan_id=${RO_PLAN}`,
  session,
});
const html = await page.text();
log(`planner html: status=${page.status} bytes=${html.length}`);
for (const line of formatPlannerHtmlSummary(summarizePlannerHtml(html))) log(line);
log(stop ? "СТОП-ПРАВИЛО: расхождение контрольного объекта" : "OK probe 471 complete");
process.exit(stop ? 80 : 0);
