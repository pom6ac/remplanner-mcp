// 471 (исправление ревью 469): живая контрольная проба — ТОЛЬКО GET, ОДИН
// прогон. Цели: (а) сверка контрольного READONLY-объекта (СТОП-правило 471:
// расхождение plan_id/save_id с ожиданием → прекратить и доложить);
// (б) агрегаты страницы /planner/ по белому списку (ниже, в этом файле).
// Объекты и plan_id — только из env (конвенция отчёта 257):
//   REMPLANNER_READONLY_OBJECT_ID / REMPLANNER_READONLY_PLAN_ID /
//   REMPLANNER_READONLY_EXPECT_SAVE_ID — save_id из пробы 468 (43).
// Лог: .orca-reports/tmp/471-1.log. Ключ сессии и тела ответов наружу не идут:
// stdout и файл пишут одни и те же строки белого списка.
// 473 (ревью №1 и доп. major 3): ID — только числовые (/^\d+$/, иначе маска);
// при СТОП-расхождении проба завершается ДО запроса страницы — второй GET
// не выполняется (проверяется тестом 475 с подменой транспорта).
// 478 (финальный фикс): белый список вывода перенесён СЮДА из удалённой
// разведочной пробы 468-html-summary.ts (477 blocker №1) — маска ID и агрегаты
// страницы /planner/ живут рядом с их единственным живым потребителем.
import { mkdirSync, writeFileSync, appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { loadSession } from "../../src/session.ts";
import { STATE_PATH } from "../../src/config.ts";
import { httpRequestJson, httpRequestRaw } from "../../src/http.ts";
import { parseLoadResponse } from "../../src/api.ts";
import { parsePlanListing } from "../../src/variants.ts";

// ---------------------------------------------------------------- белый список вывода

export type PlannerHtmlSummary = {
  /** Разметка списка распознана полностью (контейнер + элементы внутри). */
  listing_complete: boolean;
  /** Перечень частичный: элементы вне контейнера (или контейнер не найден). */
  listing_partial: boolean;
  /** Элементов списка внутри контейнера. */
  listing_items: number;
  /** Элементов с классом item вне распознанного контейнера (совпадения класса). */
  listing_class_hits_outside: number;
  /** Различных data-plan_id у элементов списка. */
  distinct_plan_ids: number;
  /** Различных data-floor_id у элементов списка. */
  distinct_floor_ids: number;
  /** Элементов с классом active. */
  active_items: number;
  /** У body страницы есть атрибут data-plan_id. */
  body_has_plan_id: boolean;
  /** Контейнер #planner_subobjects найден — флаг из распознавания контейнера
   *  (ревью 473: не выводится из complete/partial). */
  container_found: boolean;
};

/** ID наружу — только числовая строка (ревью 473 №1): нечисловое значение —
 *  маска, сам текст наружу не идёт. */
export function maskId(value: unknown): string {
  const s = String(value ?? "");
  return /^\d+$/.test(s) ? s : "<не-числовой>";
}

/** Агрегаты страницы /planner/ по белому списку: только счётчики и признаки. */
export function summarizePlannerHtml(html: string): PlannerHtmlSummary {
  const listing = parsePlanListing(html);
  // совпадения класса списка по всей странице — диагностика полноты контейнера
  const classHits = html.match(/planner_subobjects_listing_item/g);
  const bodyTag = /<body\b[^>]*>/i.exec(html)?.[0] ?? "";
  return {
    listing_complete: listing.complete,
    listing_partial: listing.partial,
    listing_items: listing.plans.length,
    listing_class_hits_outside: listing.partial ? Math.max(0, (classHits?.length ?? 0) - listing.plans.length) : 0,
    distinct_plan_ids: new Set(listing.plans.map((p) => p.plan_id)).size,
    distinct_floor_ids: new Set(listing.plans.map((p) => p.floor_id ?? "")).size,
    active_items: listing.plans.filter((p) => p.active).length,
    body_has_plan_id: /\bdata-plan_id\s*=/.test(bodyTag),
    container_found: listing.container_found,
  };
}

/** Строки для вывода (stdout и лог — один и тот же белый список). */
export function formatPlannerHtmlSummary(s: PlannerHtmlSummary): string[] {
  return [
    `planner html summary: container_found=${s.container_found} complete=${s.listing_complete} partial=${s.listing_partial}`,
    `listing: items=${s.listing_items} distinct_plan_ids=${s.distinct_plan_ids} distinct_floor_ids=${s.distinct_floor_ids} active=${s.active_items} class_hits_outside=${s.listing_class_hits_outside}`,
    `body: has_plan_id=${s.body_has_plan_id}`,
  ];
}

/** Каналы пробы: транспорт и лог подменяются в тестах (475). */
export type ReadonlyCheckIo = {
  env: { objectId: string; planId: string; expectSaveId?: string };
  getJson: (path: string) => Promise<Record<string, unknown>>;
  getRaw: (path: string) => Promise<{ status: number; text: () => Promise<string> }>;
  log: (line: string) => void;
  sleep: (ms: number) => Promise<void>;
};

export type ReadonlyCheckOutcome = { code: number; stop: boolean };

/** Шаги пробы 471: при СТОП-расхождении — ровно один GET, страницы не будет. */
export async function runReadonlyCheck(io: ReadonlyCheckIo): Promise<ReadonlyCheckOutcome> {
  const { objectId, planId, expectSaveId } = io.env;
  // id из env — только числовые (ревью 473 №1): нечисловые в запрос не идут
  if (!/^\d+$/.test(objectId) || !/^\d+$/.test(planId) || (expectSaveId !== undefined && expectSaveId !== "" && !/^\d+$/.test(expectSaveId))) {
    io.log("конфигурация: object_id/plan_id/expect_save_id должны быть числовыми id");
    return { code: 1, stop: false };
  }

  // --- 1) контрольный объект: ОДИН GET с plan_id из env (СТОП-правило) ---
  const ro = await io.getJson(`/setup/api/planner/?object_id=${objectId}&plan_id=${planId}`);
  const parsed = parseLoadResponse(ro as never);
  const match = parsed.plan_id === planId;
  io.log(`readonly: plan_id=${maskId(parsed.plan_id)} save_id=${maskId(parsed.save_id)} data_bytes=${(ro["data"] as string | undefined)?.length ?? 0} match=${match}`);
  let stop = false;
  if (!match) {
    io.log(`СТОП: plan_id ответа ${maskId(parsed.plan_id)} ≠ ожидаемого ${planId}`);
    stop = true;
  }
  if (expectSaveId !== undefined && expectSaveId !== "" && parsed.save_id !== expectSaveId) {
    io.log(`СТОП: save_id ${maskId(parsed.save_id)} ≠ ожидаемого из 468 (${expectSaveId})`);
    stop = true;
  }
  // СТОП-правило (473 доп. major 3): расхождение — завершить ДО запроса страницы
  if (stop) {
    io.log("СТОП-ПРАВИЛО: расхождение контрольного объекта");
    return { code: 80, stop: true };
  }

  // --- 2) страница /planner/ (GET): агрегаты по белому списку ---
  const page = await io.getRaw(`/planner/?object_id=${objectId}&plan_id=${planId}`);
  const html = await page.text();
  io.log(`planner html: status=${page.status} bytes=${html.length}`);
  for (const line of formatPlannerHtmlSummary(summarizePlannerHtml(html))) io.log(line);
  io.log("OK probe 471 complete");
  return { code: 0, stop: false };
}

async function main(): Promise<void> {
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
  writeFileSync(LOG, `# 471 probe 1 ${new Date().toISOString()} GET-only\n`);

  const session = loadSession(STATE_PATH);
  const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
  // stdout и файл получают одни и те же строки белого списка (471)
  const log = (s: string): void => {
    appendFileSync(LOG, s + "\n");
    console.log(s);
  };
  const out = await runReadonlyCheck({
    env: { objectId: RO_OBJECT, planId: RO_PLAN, expectSaveId: RO_EXPECT_SAVE },
    getJson: (path) => httpRequestJson<Record<string, unknown>>({ path, session }),
    getRaw: (path) => httpRequestRaw({ path, session }),
    log,
    sleep,
  });
  process.exit(out.code);
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) await main();
