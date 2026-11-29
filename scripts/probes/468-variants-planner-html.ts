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
// 473 (ревью №1 blocker): белый список для ОБОИХ получателей — счётчики,
// булевы и числовые ID (/^\d+$/, иначе маска maskId). Никаких произвольных
// ключей JSON (planner/new — только число полей и размер) и значений
// model.plan_id без проверки формата. Логика пробы — runPlannerHtmlProbe(io):
// транспорт подменяется в тестах (475), а main лишь подключает сеть и файл.
import { mkdirSync, writeFileSync, appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { loadSession } from "../../src/session.ts";
import { STATE_PATH } from "../../src/config.ts";
import { httpRequestJson, httpRequestRaw } from "../../src/http.ts";
import { parseLoadResponse } from "../../src/api.ts";
import { summarizePlannerHtml, formatPlannerHtmlSummary, maskId } from "./468-html-summary.ts";

/** Каналы пробы: транспорт и лог подменяются в тестах (475). */
export type ProbeIo = {
  env: { devObject: string; devPlan: string };
  getJson: (path: string) => Promise<Record<string, unknown>>;
  getRaw: (path: string) => Promise<{ status: number; text: () => Promise<string> }>;
  log: (line: string) => void;
  sleep: (ms: number) => Promise<void>;
};

/** Шаги пробы 468-2: только строки белого списка идут в io.log (stdout+файл). */
export async function runPlannerHtmlProbe(io: ProbeIo): Promise<void> {
  const { devObject, devPlan } = io.env;
  const log = io.log;

  // --- 1) dev-объект с верным plan_id: только разрешённые поля ответа ---
  const load = await io.getJson(`/setup/api/planner/?object_id=${devObject}&plan_id=${devPlan}`);
  const parsed = parseLoadResponse(load as never);
  // model.plan_id — только через maskId (ревью 473 №1): нечисловое значение в
  // модели редактора наружу не идёт; plan_id/save_id ответа проверяет parseLoadResponse
  const modelPlanId = (parsed.model as Record<string, unknown> | undefined)?.["plan_id"];
  log(`dev load: plan_id=${maskId(parsed.plan_id)} save_id=${maskId(parsed.save_id)} data_bytes=${(load["data"] as string | undefined)?.length ?? 0} model.plan_id=${maskId(modelPlanId)}`);
  const wallsCount = Object.keys((parsed.model as Record<string, unknown>)["walls"] as Record<string, unknown> ?? {}).length;
  log(`dev model: walls=${wallsCount}`);
  await io.sleep(2500);

  // --- 2) HTML страницы /planner/ (как в браузере): агрегаты по белому списку ---
  const page = await io.getRaw(`/planner/?object_id=${devObject}&plan_id=${devPlan}`);
  const html = await page.text();
  log(`planner html: status=${page.status} bytes=${html.length}`);
  for (const line of formatPlannerHtmlSummary(summarizePlannerHtml(html))) log(line);
  await io.sleep(2500);

  // --- 3) опрос /setup/api/planner/new/ (GET, штатный поллинг редактора):
  // только счётчики (ревью 473 №1): имена ключей и тела наружу не идут
  try {
    const nw = await io.getJson("/setup/api/planner/new/");
    log(`planner/new: top_level_fields=${Object.keys(nw).length} bytes=${JSON.stringify(nw).length}`);
  } catch (e) {
    log(`planner/new: ${e instanceof Error ? e.message : String(e)}`);
  }
  await io.sleep(2500);

  // --- 4) контроль: save_id dev-объекта не изменился ---
  const after = await io.getJson(`/setup/api/planner/?object_id=${devObject}&plan_id=${devPlan}`);
  const afterParsed = parseLoadResponse(after as never);
  log(`контроль: save_id до=${maskId(parsed.save_id)} после=${maskId(afterParsed.save_id)} unchanged=${parsed.save_id === afterParsed.save_id}`);
  log("OK probe 2 complete");
}

async function main(): Promise<void> {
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
  writeFileSync(LOG, `# 468 probe 2 ${new Date().toISOString()} GET-only\n`);

  const session = loadSession(STATE_PATH);
  const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
  // stdout и файл получают одни и те же строки белого списка (471)
  const log = (s: string): void => {
    appendFileSync(LOG, s + "\n");
    console.log(s);
  };
  await runPlannerHtmlProbe({
    env: { devObject: DEV_OBJECT, devPlan: DEV_PLAN },
    getJson: (path) => httpRequestJson<Record<string, unknown>>({ path, session }),
    getRaw: (path) => httpRequestRaw({ path, session }),
    log,
    sleep,
  });
  process.exit(0);
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) await main();
