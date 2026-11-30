// 503: диагностика перечня планировок (ОДИН GET /planner/?object_id=…, без записей).
// Печатаются ТОЛЬКО статусы/счётчики: complete/partial (да/нет), число элементов,
// вхождение конкретных plan_id (да/нет — значения из env). Сырой HTML не печатается.
// ID — только из env: REMPLANNER_PROBE_OBJECT_ID, REMPLANNER_PROBE_PLAN_ID, REMPLANNER_PROBE_READONLY_PLAN_ID.
import { loadSession } from "../../src/session.ts";
import { STATE_PATH } from "../../src/config.ts";
import { fetchPlannerPage } from "../../src/api.ts";
import { parsePlanListing } from "../../src/variants.ts";

const objectId = process.env["REMPLANNER_PROBE_OBJECT_ID"] ?? "";
const planId = process.env["REMPLANNER_PROBE_PLAN_ID"] ?? "";
const roPlanId = process.env["REMPLANNER_PROBE_READONLY_PLAN_ID"] ?? "";
if (!objectId || !planId) {
  console.error("нужны REMPLANNER_PROBE_OBJECT_ID и REMPLANNER_PROBE_PLAN_ID");
  process.exit(1);
}
setTimeout(() => { console.error("WATCHDOG"); process.exit(90); }, 3 * 60_000).unref();

const session = loadSession(STATE_PATH);
const html = await fetchPlannerPage(session, objectId);
const listing = parsePlanListing(html);
const has = (id: string): "yes" | "no" => (listing.plans.some((p) => p.plan_id === id) ? "yes" : "no");
console.log(`listing: complete=${listing.complete ? "yes" : "no"} partial=${listing.partial ? "yes" : "no"} container_found=${listing.container_found ? "yes" : "no"}`);
console.log(`plans_count: ${listing.plans.length}`);
console.log(`expected_plan_in_listing: ${has(planId)}`);
if (roPlanId) console.log(`readonly_plan_in_listing: ${has(roPlanId)}`);
for (const p of listing.plans) console.log(`item: plan_id=${p.plan_id} floor=${p.floor_id ?? "-"} active=${p.active ? "yes" : "no"} name_len=${p.name.length}`);
