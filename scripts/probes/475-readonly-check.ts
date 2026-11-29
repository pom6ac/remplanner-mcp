// 475 (fix-2 feat/p1): живая контрольная проба — ТОЛЬКО GET, ОДИН прогон.
// Повторно использует проверенную логику 471 (runReadonlyCheck): сверка
// контрольного READONLY-объекта (СТОП-правило: расхождение plan_id/save_id →
// прекратить ДО запроса страницы) и агрегаты страницы /planner/ по белому
// списку. Объекты и plan_id — только из env (конвенция отчёта 257):
//   REMPLANNER_READONLY_OBJECT_ID / REMPLANNER_READONLY_PLAN_ID /
//   REMPLANNER_READONLY_EXPECT_SAVE_ID.
// Лог: .orca-reports/tmp/475-1.log — stdout и файл пишут одни и те же строки
// белого списка (473 №1); после пробы по логу считается счётчик секретов.
import { mkdirSync, writeFileSync, appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { loadSession } from "../../src/session.ts";
import { STATE_PATH } from "../../src/config.ts";
import { httpRequestJson, httpRequestRaw } from "../../src/http.ts";
import { runReadonlyCheck } from "./471-readonly-check.ts";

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
  const LOG = ".orca-reports/tmp/475-1.log";
  writeFileSync(LOG, `# 475 probe 1 ${new Date().toISOString()} GET-only\n`);

  const session = loadSession(STATE_PATH);
  const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
  // stdout и файл получают одни и те же строки белого списка (473 №1)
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
