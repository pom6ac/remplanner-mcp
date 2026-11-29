// 468 (P1, часть 1), проба 2: ТОЛЬКО GET. (а) подтверждение загрузки dev-объекта
// с верным plan_id (env; отчёт 257); (б) поиск перечня планировок (вариантов) в
// HTML страницы /planner/ — серверный рендер списка планов этажа. Контрольный
// объект в этой пробе НЕ читается (единственный GET сделан в пробе 1).
// Лог: .orca-reports/tmp/468-2.log. Тело модели наружу не печатается.
import { mkdirSync, writeFileSync, appendFileSync } from "node:fs";
import { loadSession } from "../../src/session.ts";
import { STATE_PATH } from "../../src/config.ts";
import { httpRequestJson, httpRequestRaw } from "../../src/http.ts";
import { parseLoadResponse } from "../../src/api.ts";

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

// --- 1) dev-объект с верным plan_id ---
const load = await httpRequestJson<Record<string, unknown>>({
  path: `/setup/api/planner/?object_id=${DEV_OBJECT}&plan_id=${DEV_PLAN}`,
  session,
});
const parsed = parseLoadResponse(load as never);
log(`dev load: plan_id=${parsed.plan_id} save_id=${parsed.save_id} data_bytes=${(load["data"] as string | undefined)?.length ?? 0} model.plan_id=${String((parsed.model as Record<string, unknown>)["plan_id"] ?? "<нет>")} floors=${JSON.stringify(load["floors"])}`);
const wallsCount = Object.keys((parsed.model as Record<string, unknown>)["walls"] as Record<string, unknown> ?? {}).length;
log(`dev model: walls=${wallsCount}`);
await sleep(2500);

// --- 2) HTML страницы /planner/ (как в браузере): ищем серверный список планов ---
const res = await httpRequestRaw({
  path: `/planner/?object_id=${DEV_OBJECT}&plan_id=${DEV_PLAN}`,
  session,
});
const html = await res.text();
log(`planner html: status=${res.status} bytes=${html.length}`);
// body-атрибуты
const bodyTag = /<body[^>]*>/i.exec(html)?.[0] ?? "";
log(`body tag: ${bodyTag.replace(/\s+/g, " ").slice(0, 400)}`);
// подстроки вокруг plan (варианты планировок): все вхождения plan_id/plan_name/Планировка
const hits: string[] = [];
for (const m of html.matchAll(/.{0,120}(data-plan[_a-z]*|plan_list|plans\s*[:=]|plan_name|switch_plan|plan_select|Планировка\s+\d).{0,200}/gi)) {
  const frag = m[0].replace(/\s+/g, " ");
  if (!hits.some((h) => h === frag)) hits.push(frag);
  if (hits.length >= 25) break;
}
log(`fragments (${hits.length}):`);
for (const h of hits) log(`  · ${h.slice(0, 320)}`);
await sleep(2500);

// --- 3) опрос /setup/api/planner/new/ (GET, штатный поллинг редактора) ---
try {
  const nw = await httpRequestJson<Record<string, unknown>>({ path: "/setup/api/planner/new/", session });
  const s = JSON.stringify(nw);
  log(`planner/new: keys=${Object.keys(nw).join(",")} bytes=${s.length}`);
  if (s.length < 1500) log(`planner/new body: ${s.slice(0, 1400)}`);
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
