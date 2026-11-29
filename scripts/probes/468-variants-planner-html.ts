// 468 (P1, часть 1), проба 2: ТОЛЬКО GET. (а) подтверждение загрузки dev-объекта
// с верным plan_id (env; отчёт 257); (б) поиск перечня планировок (вариантов) в
// HTML страницы /planner/ — серверный рендер списка планов этажа. Контрольный
// объект в этой пробе НЕ читается (единственный GET сделан в пробе 1).
// Лог: .orca-reports/tmp/468-2.log. Тело модели наружу не печатается.
//
// 471 (ревью 469 №1, blocker): вывод — ТОЛЬКО разрешённые поля и агрегаты из
// 468-html-summary.ts. Никаких сырых тегов body, фрагментов страницы и тел
// ответов: в странице /planner/ есть ключ сессии (data-authkey у body) —
// печать фрагментов в stdout и файл привела к его утечке в логе 468-2.
// Оба канала (stdout и файл) пишут одни и те же строки белого списка.
import { mkdirSync, writeFileSync, appendFileSync } from "node:fs";
import { loadSession } from "../../src/session.ts";
import { STATE_PATH } from "../../src/config.ts";
import { httpRequestJson, httpRequestRaw } from "../../src/http.ts";
import { parseLoadResponse } from "../../src/api.ts";
import { summarizePlannerHtml, formatPlannerHtmlSummary } from "./468-html-summary.ts";

const DEV_OBJECT = process.env["REMPLANNER_DEV_OBJECT_ID"] ?? "";
const DEV_PLAN = process.env["REMPLANNER_DEV_PLAN_ID"] ?? "";
if (!DEV_OBJECT || !DEV_PLAN) { console.error("нужны REMPLANNER_DEV_OBJECT_ID и REMPLANNER_DEV_PLAN_ID"); process.exit(1); }

const WATCHDOG = setTimeout(() => {
  console.error("TIMEOUT: watchdog 3 минуты истёк");
  process.exit(90);
}, 3 * 60_000);
WATCHDOG.unref();

mkdirSync(".orca-reports/tmp", { recursive: true });
const LOG = ".orca-reports/tmp/468-2.log";
const log = (s: string): void => {
  appendFileSync(LOG, s + "\n");
  console.log(s);
};
writeFileSync(LOG, `# 468 probe 2 ${new Date().toISOString()} GET-only\n`);

const session = loadSession(STATE_PATH);
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

// --- 1) dev-объект с верным plan_id: только разрешённые поля ответа ---
const load = await httpRequestJson<Record<string, unknown>>({
  path: `/setup/api/planner/?object_id=${DEV_OBJECT}&plan_id=${DEV_PLAN}`,
  session,
});
const parsed = parseLoadResponse(load as never);
log(`dev load: plan_id=${parsed.plan_id} save_id=${parsed.save_id} data_bytes=${(load["data"] as string | undefined)?.length ?? 0} model.plan_id=${String((parsed.model as Record<string, unknown>)["plan_id"] ?? "<нет>")}`);
const wallsCount = Object.keys((parsed.model as Record<string, unknown>)["walls"] as Record<string, unknown> ?? {}).length;
log(`dev model: walls=${wallsCount}`);
await sleep(2500);

// --- 2) HTML страницы /planner/ (как в браузере): агрегаты по белому списку ---
const page = await httpRequestRaw({
  path: `/planner/?object_id=${DEV_OBJECT}&plan_id=${DEV_PLAN}`,
  session,
});
const html = await page.text();
log(`planner html: status=${page.status} bytes=${html.length}`);
for (const line of formatPlannerHtmlSummary(summarizePlannerHtml(html))) log(line);
await sleep(2500);

// --- 3) опрос /setup/api/planner/new/ (GET, штатный поллинг редактора): только ключи и размер ---
try {
  const nw = await httpRequestJson<Record<string, unknown>>({ path: "/setup/api/planner/new/", session });
  const s = JSON.stringify(nw);
  log(`planner/new: keys=${Object.keys(nw).join(",")} bytes=${s.length}`);
} catch (e) {
  log(`planner/new: ${e instanceof Error ? e.message : String(e)}`);
}
await sleep(2500);

// --- 4) контроль: save_id dev-объекта не изменился ---
const after = await httpRequestJson<Record<string, unknown>>({
  path: `/setup/api/planner/?object_id=${DEV_OBJECT}&plan_id=${DEV_PLAN}`,
  session,
});
const afterParsed = parseLoadResponse(after as never);
log(`контроль: save_id до=${parsed.save_id} после=${afterParsed.save_id} unchanged=${parsed.save_id === afterParsed.save_id}`);
log("OK probe 2 complete");
process.exit(0);
