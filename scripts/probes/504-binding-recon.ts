// 504: разведка привязки object_id ↔ plan_id (ТОЛЬКО GET, ровно 5 запросов).
// Вопрос: каким запросом сервер достоверно отдаёт перечень/принадлежность
// планировок ИМЕННО запрошенного объекта при cookie сессии на чужой объект.
// Шаги:
//   1) GET /planner/?object_id=DEV              — перечень из cookie (контроль 503);
//   2) GET /setup/api/planner/?object_id=DEV&plan_id=DEVPLAN   — echo API модели;
//   3) GET /setup/api/planner/?object_id=DEV&plan_id=FOREIGN   — чужой план из шага 1;
//   4) GET /setup/api/planner/?object_id=DEV&plan_id=BOGUS     — несуществующий план;
//   5) GET /planner/?object_id=DEV&plan_id=DEVPLAN             — штатный переход редактора.
// Вывод — белый список: статусы/да-нет/счётчики; plan_id элементов перечня —
// как в пробе 503-listing-diag (нужны для выбора FOREIGN). Сырой HTML/JSON
// сайта не печатается. ID — только из env: REMPLANNER_PROBE_OBJECT_ID,
// REMPLANNER_PROBE_PLAN_ID, REMPLANNER_PROBE_READONLY_ID,
// REMPLANNER_PROBE_READONLY_PLAN_ID.
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadSession, type SessionState } from "../../src/session.ts";
import { STATE_PATH } from "../../src/config.ts";
import { fetchPlannerPage, loadModel, type LoadedModel } from "../../src/api.ts";
import { parsePlanListing } from "../../src/variants.ts";
import { gitRepoRoot } from "../../src/repo-root.ts";
import { assertNoReadonlyCollision } from "./probe-guard.ts";

const objectId = process.env["REMPLANNER_PROBE_OBJECT_ID"] ?? "";
const planId = process.env["REMPLANNER_PROBE_PLAN_ID"] ?? "";
const readonlyId = process.env["REMPLANNER_PROBE_READONLY_ID"] ?? "";
const readonlyPlanId = process.env["REMPLANNER_PROBE_READONLY_PLAN_ID"] ?? "";
if (!objectId || !planId || !readonlyId || !readonlyPlanId) {
  console.error("нужны REMPLANNER_PROBE_OBJECT_ID, REMPLANNER_PROBE_PLAN_ID, REMPLANNER_PROBE_READONLY_ID, REMPLANNER_PROBE_READONLY_PLAN_ID");
  process.exit(1);
}
try {
  assertNoReadonlyCollision(objectId, planId, readonlyId, readonlyPlanId);
} catch (e) {
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(1);
}
const ROOT_DIR = (): string => {
  const root = gitRepoRoot();
  if (!root) throw new Error("корень репо не найден (git недоступен) — пробы нельзя адресовать");
  return root;
};
mkdirSync(join(ROOT_DIR(), ".orca-reports/tmp"), { recursive: true });
const LOG = join(ROOT_DIR(), ".orca-reports/tmp", "504-recon.log");
writeFileSync(LOG, `# 504 recon ${new Date().toISOString()} GET only, 5 requests\n`);
const log = (s: string): void => {
  appendFileSync(LOG, s + "\n");
  console.log(s);
};
setTimeout(() => { console.error("WATCHDOG"); process.exit(90); }, 5 * 60_000).unref();

const yn = (b: boolean): string => (b ? "yes" : "no");
const cookieOf = (session: SessionState, name: string): string =>
  (session.cookies as { name: string; value: string }[]).find((c) => c.name === name)?.value ?? "";

let requests = 0;
const session = loadSession(STATE_PATH);
log(`cookie_before: object_id_match_dev=${yn(cookieOf(session, "object_id") === objectId)} object_plan_id_present=${yn(cookieOf(session, "object_plan_id") !== "")}`);

// Шаг 1: перечень из страницы /planner/ (контроль дефекта 503: список из cookie)
requests++;
const html1 = await fetchPlannerPage(session, objectId);
const listing1 = parsePlanListing(html1);
log(`step1_page_no_plan: complete=${yn(listing1.complete)} partial=${yn(listing1.partial)} plans_count=${listing1.plans.length}`);
for (const p of listing1.plans) {
  log(`step1_item: plan_id=${p.plan_id} floor=${p.floor_id ?? "-"} active=${yn(p.active)} name_len=${p.name.length}`);
}
const foreign = listing1.plans.map((p) => p.plan_id).find((id) => id !== planId && id !== readonlyPlanId) ?? "";

/** Белый список ответа API модели: только совпадения да/нет и счётчики. */
const reportModel = (tag: string, m: LoadedModel): void => {
  log(`${tag}: echo_object_match=${yn(m.object_id === objectId)} echo_plan_match=${yn(m.plan_id === planId)}`);
  log(`${tag}: echo_plan_is_requested=${yn(m.plan_id === (tag.includes("devplan") ? planId : ""))}`);
  log(`${tag}: data_empty=${yn(m.data_empty === true)} save_id_nonzero=${yn(m.save_id !== "" && m.save_id !== "0")}`);
  const modelId = m.model["id"];
  const modelPlanId = m.model["plan_id"];
  log(`${tag}: model_id_match=${yn(String(modelId ?? "") === objectId)} model_plan_id_match=${yn(String(modelPlanId ?? "") === planId)}`);
  const walls = m.model["walls"];
  const items = m.model["items"];
  log(`${tag}: walls=${typeof walls === "object" && walls !== null ? Object.keys(walls as object).length : 0} items=${typeof items === "object" && items !== null ? Object.keys(items as object).length : 0}`);
};

// Шаг 2: API модели — запрошенная пара (DEV, DEVPLAN)
requests++;
const m2 = await loadModel(session, objectId, planId);
reportModel("step2_model_devplan", m2);

// Шаг 3: API модели — чужой план (из перечня шага 1; не READONLY-план)
if (foreign !== "") {
  requests++;
  const m3 = await loadModel(session, objectId, foreign);
  log(`step3_model_foreign: foreign_plan_from_listing=yes`);
  log(`step3_model_foreign: echo_object_match_dev=${yn(m3.object_id === objectId)} echo_plan_eq_foreign=${yn(m3.plan_id === foreign)} echo_plan_eq_devplan=${yn(m3.plan_id === planId)}`);
  log(`step3_model_foreign: data_empty=${yn(m3.data_empty === true)} save_id_nonzero=${yn(m3.save_id !== "" && m3.save_id !== "0")}`);
  const walls3 = m3.model["walls"];
  log(`step3_model_foreign: walls=${typeof walls3 === "object" && walls3 !== null ? Object.keys(walls3 as object).length : 0}`);
} else {
  log("step3_model_foreign: skipped (в перечне шага 1 нет чужого плана)");
}

// Шаг 4: API модели — заведомо несуществующий план
requests++;
const m4 = await loadModel(session, objectId, "999999999");
log(`step4_model_bogus: echo_object_match=${yn(m4.object_id === objectId)} echo_plan_eq_bogus=${yn(m4.plan_id === "999999999")} data_empty=${yn(m4.data_empty === true)} save_id_nonzero=${yn(m4.save_id !== "" && m4.save_id !== "0")}`);
const walls4 = m4.model["walls"];
log(`step4_model_bogus: walls=${typeof walls4 === "object" && walls4 !== null ? Object.keys(walls4 as object).length : 0}`);

// Шаг 5: штатный переход редактора — страница с парой (DEV, DEVPLAN)
requests++;
const html5 = await fetchPlannerPage(session, objectId, planId);
const listing5 = parsePlanListing(html5);
log(`step5_page_with_plan: complete=${yn(listing5.complete)} partial=${yn(listing5.partial)} plans_count=${listing5.plans.length}`);
log(`step5_page_with_plan: devplan_in_listing=${yn(listing5.plans.some((p) => p.plan_id === planId))}`);
for (const p of listing5.plans) {
  log(`step5_item: plan_id=${p.plan_id} active=${yn(p.active)}`);
}
log(`step5_cookie_after: object_id_match_dev=${yn(cookieOf(session, "object_id") === objectId)} object_plan_id_eq_devplan=${yn(cookieOf(session, "object_plan_id") === planId)}`);

log(`requests_total: ${requests}`);
log("done");
process.exit(0);
