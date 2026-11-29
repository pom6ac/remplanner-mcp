// 468 (P1, часть 1): разведка вариантов планировок — ТОЛЬКО GET, без записи.
// Цели: (а) форма поля floors ответа GET /setup/api/planner/ у объекта с
// несколькими планировками; (б) связь object_id ↔ plan_id; (в) счётчик
// «Планировки: N» из ЛК (/client/). Объекты и plan_id — только из env
// (в коде проб id проекта/плана не хранятся; конвенция отчёта 257).
//   REMPLANNER_DEV_OBJECT_ID / REMPLANNER_DEV_PLAN_ID — dev-объект;
//   REMPLANNER_READONLY_OBJECT_ID / REMPLANNER_READONLY_PLAN_ID — контрольный
//   объект, ОДИН GET без записи.
// Лог: .orca-reports/tmp/468-1.log. ПДн: тело data модели наружу не печатается
// (только длина и plan_id внутри).
import { mkdirSync, writeFileSync, appendFileSync } from "node:fs";
import { loadSession } from "../../src/session.ts";
import { STATE_PATH } from "../../src/config.ts";
import { httpRequestJson } from "../../src/http.ts";
import { parseLoadResponse } from "../../src/api.ts";
import { maskId } from "./468-html-summary.ts";

const DEV_OBJECT = process.env["REMPLANNER_DEV_OBJECT_ID"];
const DEV_PLAN = process.env["REMPLANNER_DEV_PLAN_ID"];
const READONLY_OBJECT = process.env["REMPLANNER_READONLY_OBJECT_ID"];
const READONLY_PLAN = process.env["REMPLANNER_READONLY_PLAN_ID"];
if (!DEV_OBJECT || !DEV_PLAN || !READONLY_OBJECT || !READONLY_PLAN) {
  console.error("нужны REMPLANNER_DEV_OBJECT_ID, REMPLANNER_DEV_PLAN_ID, REMPLANNER_READONLY_OBJECT_ID, REMPLANNER_READONLY_PLAN_ID");
  process.exit(1);
}

const WATCHDOG = setTimeout(() => {
  console.error("TIMEOUT: watchdog 3 минуты истёк");
  process.exit(90);
}, 3 * 60_000);
WATCHDOG.unref();

mkdirSync(".orca-reports/tmp", { recursive: true });
const LOG = ".orca-reports/tmp/468-1.log";
const log = (s: string): void => {
  appendFileSync(LOG, s + "\n");
  console.log(s);
};
writeFileSync(LOG, `# 468 probe 1 ${new Date().toISOString()} GET-only\n`);

const session = loadSession(STATE_PATH);
log(`session: account=${session.account === true}, cookies=${session.cookies.length}`);

type Raw = {
  object_id?: unknown; plan_id?: unknown; floor_id?: unknown; save_id?: unknown;
  data?: unknown; floors?: unknown; units?: unknown; switches?: unknown;
};

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** GET /setup/api/planner/ — только чтение. */
async function get(objectId: string, planId?: string): Promise<Raw> {
  const q = new URLSearchParams({ object_id: objectId });
  if (planId !== undefined) q.set("plan_id", planId);
  return httpRequestJson<Raw>({
    path: `/setup/api/planner/?${q.toString()}`,
    session,
  });
}

function summarize(r: Raw, label: string): void {
  const parsed = parseLoadResponse(r as never);
  log(`\n== ${label} ==`);
  // 473 (ревью №1): ID — после проверки формата (parseLoadResponse/maskId);
  // floors и switches — только агрегаты формы, никакой сериализации значений
  log(`object_id=${maskId(parsed.object_id)} plan_id=${maskId(parsed.plan_id)} floor_id=${maskId(r.floor_id)} save_id=${maskId(parsed.save_id)} units=${parsed.units}`);
  log(`data: bytes=${(r.data as string | undefined)?.length ?? 0} data_empty=${parsed.data_empty === true}`);
  const modelPlanId = (parsed.model as Record<string, unknown> | undefined)?.["plan_id"];
  log(`model.plan_id=${maskId(modelPlanId)}`);
  const fl = r.floors;
  const floorsDesc = fl !== null && typeof fl === "object"
    ? `object keys=${Object.keys(fl as Record<string, unknown>).length} values_numeric=${Object.values(fl as Record<string, unknown>).every((v) => /^\d+$/.test(String(v ?? "")))}`
    : `type=${fl === null ? "null" : typeof fl}`;
  log(`floors: ${floorsDesc}`);
  const sw = r.switches;
  log(`switches: ${Array.isArray(sw) ? `array len=${sw.length}` : sw === null || typeof sw !== "object" ? `type=${String(sw)}` : `object keys=${Object.keys(sw as Record<string, unknown>).length}`}`);
}

// --- 1) dev-объект: чтение без plan_id (сервер отдаёт активную планировку) ---
const active = await get(DEV_OBJECT);
summarize(active, "dev без plan_id (активная)");
await sleep(2500);

// --- 2) dev-объект: заведомо НЕСУЩЕСТВУЮЩИЙ plan_id=1 (поведение при несовпадении) ---
const wrong = await get(DEV_OBJECT, "1");
summarize(wrong, "dev plan_id=1 (несуществующая)");
await sleep(2500);

// --- 3) ЛК: счётчик планировок (GET /client/) — id и счётчики, тело целиком не печатаем ---
try {
  const [{ fetchClientPage, parseClientPage }] = await Promise.all([import("../../src/api.ts")]);
  const info = parseClientPage(await fetchClientPage(session));
  log(`\n== /client/ ==`);
  log(`tariff=${info.tariff} projects=${info.projects.length}`);
  for (const p of info.projects) {
    log(`object_id=${p.object_id} title_len=${p.title.length} floors=${p.floors} plans=${p.plans} backups=${p.backups}`);
  }
} catch (e) {
  log(`/client/: ${e instanceof Error ? e.message : String(e)}`);
}
await sleep(2500);

// --- 4) контрольный объект: ОДИН GET с plan_id из env ---
const ro = await get(READONLY_OBJECT, READONLY_PLAN);
summarize(ro, `readonly plan_id=${READONLY_PLAN}`);

// --- повторная сверка save_id dev-объекта: чтение ничего не меняет ---
await sleep(2500);
const after = await get(DEV_OBJECT, DEV_PLAN);
const mainParsed = parseLoadResponse(after as never);
log(`\n== контроль ==`);
log(`readonly plan_id ответа=${maskId(ro.plan_id)} ожидался=${READONLY_PLAN} match=${String(ro.plan_id ?? "") === READONLY_PLAN}`);
log(`readonly save_id=${maskId(ro.save_id)}`);
log(`dev save_id после=${maskId(mainParsed.save_id)} data_bytes=${(after["data"] as string | undefined)?.length ?? 0}`);
log("OK probe 1 complete");
process.exit(0);
