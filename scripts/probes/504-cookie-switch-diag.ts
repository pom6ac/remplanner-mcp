// 504: диагностика механизма переключения cookie сессии на запрошенную пару
// (2 запроса GET, redirect:"manual" — без переходов). Печатаются ТОЛЬКО
// статусы, признак редиректа, ПУТЬ location (без query) и ИМЕНА cookies из
// set-cookie — значения cookies и authkey не печатаются и наружу не идут.
// После ручного перехода (если был) — повторный GET /planner/ с ОБНОВЛЁННОЙ
// cookie-шапкой: входит ли plan_id запрошенного объекта в перечень (да/нет).
// ID — только из env: REMPLANNER_PROBE_OBJECT_ID, REMPLANNER_PROBE_PLAN_ID.
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadSession } from "../../src/session.ts";
import { STATE_PATH } from "../../src/config.ts";
import { BASE_URL, USER_AGENT } from "../../src/config.ts";
import { cookieHeader, type SessionCookie } from "../../src/session.ts";
import { parsePlanListing } from "../../src/variants.ts";
import { gitRepoRoot } from "../../src/repo-root.ts";

const objectId = process.env["REMPLANNER_PROBE_OBJECT_ID"] ?? "";
const planId = process.env["REMPLANNER_PROBE_PLAN_ID"] ?? "";
if (!objectId || !planId) {
  console.error("нужны REMPLANNER_PROBE_OBJECT_ID и REMPLANNER_PROBE_PLAN_ID");
  process.exit(1);
}
const ROOT_DIR = (): string => {
  const root = gitRepoRoot();
  if (!root) throw new Error("корень репо не найден (git недоступен) — пробы нельзя адресовать");
  return root;
};
mkdirSync(join(ROOT_DIR(), ".orca-reports/tmp"), { recursive: true });
const LOG = join(ROOT_DIR(), ".orca-reports/tmp", "504-cookie-switch.log");
writeFileSync(LOG, `# 504 cookie-switch diag ${new Date().toISOString()} GET only, ≤2 requests\n`);
const log = (s: string): void => {
  appendFileSync(LOG, s + "\n");
  console.log(s);
};
setTimeout(() => { console.error("WATCHDOG"); process.exit(90); }, 3 * 60_000).unref();
const yn = (b: boolean): string => (b ? "yes" : "no");

const session = loadSession(STATE_PATH);
const cookieNames = (): string =>
  (session.cookies as SessionCookie[]).filter((c) => c.domain.includes("remplanner")).map((c) => c.name).sort().join(",");

// Шаг 1: штатный переход редактора из ЛК — /planner/oid<OBJECT_ID>/,
// redirect:"manual"
const res1 = await fetch(`${BASE_URL}/planner/oid${objectId}/`, {
  headers: { cookie: cookieHeader(session, "remplanner.ru"), "user-agent": USER_AGENT, referer: `${BASE_URL}/client/` },
  redirect: "manual",
  signal: AbortSignal.timeout(30_000),
});
const setCookie1 = res1.headers.getSetCookie();
const names1 = setCookie1.map((raw) => raw.split("=")[0]?.trim() ?? "").filter((n) => n !== "");
const loc1 = res1.headers.get("location");
const locPath1 = loc1 !== null ? new URL(loc1, BASE_URL).pathname : "";
log(`step1: status=${res1.status} redirect=${yn(res1.status >= 300 && res1.status < 400)} location_path=${locPath1 || "-"}`);
log(`step1: set_cookie_count=${setCookie1.length} names=${names1.sort().join(",") || "-"}`);
log(`step1: session_cookie_names=${cookieNames()}`);
// применить set-cookie к сессии в памяти (значения не печатаются)
const applySetCookie = (raws: string[]): void => {
  for (const raw of raws) {
    const [pair] = raw.split(";");
    const eq = pair?.indexOf("=");
    if (!pair || eq === undefined || eq < 1) continue;
    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    const existing = (session.cookies as SessionCookie[]).findIndex((c) => c.name === name);
    const cookie: SessionCookie = { name, value, domain: "remplanner.ru", path: "/", expires: Math.floor(Date.now() / 1000) + 3600 };
    if (existing >= 0) session.cookies[existing] = cookie;
    else session.cookies.push(cookie);
  }
};
applySetCookie(setCookie1);

if (res1.status >= 300 && res1.status < 400 && loc1 !== null) {
  // Шаг 2: ручной переход по redirect с обновлённой cookie-шапкой
  const target = new URL(loc1, BASE_URL);
  const res2 = await fetch(target, {
    headers: { cookie: cookieHeader(session, "remplanner.ru"), "user-agent": USER_AGENT, referer: `${BASE_URL}/client/` },
    redirect: "manual",
    signal: AbortSignal.timeout(30_000),
  });
  const setCookie2 = res2.headers.getSetCookie();
  applySetCookie(setCookie2);
  const loc2 = res2.headers.get("location");
  log(`step2: status=${res2.status} redirect=${yn(res2.status >= 300 && res2.status < 400)} location_path=${loc2 !== null ? new URL(loc2, BASE_URL).pathname : "-"} bytes=${(await res2.text()).length}`);
  log(`step2: set_cookie_count=${setCookie2.length} names=${setCookie2.map((raw) => raw.split("=")[0]?.trim() ?? "").sort().join(",") || "-"}`);
} else {
  const html1 = await res1.text();
  const listing1 = parsePlanListing(html1);
  log(`step1: page_bytes=${html1.length} plans_count=${listing1.plans.length} devplan_in_listing=${yn(listing1.plans.some((p) => p.plan_id === planId))}`);
  // data-атрибуты страницы: чей объект/план открыт (только совпадения да/нет)
  const dataObj = /data-object-id="(\d+)"/.exec(html1)?.[1] ?? "";
  const dataPlan = /data-plan_id="(\d+)"/.exec(html1)?.[1] ?? "";
  log(`step1: page_data_object_match=${yn(dataObj === objectId)} page_data_plan_match=${yn(dataPlan === planId)}`);
  // маленькая страница: только маркеры-признаки (без сырого HTML)
  log(`step1: marker js_location=${yn(/window\.location|location\.href/.test(html1))} meta_refresh=${yn(/http-equiv=["']?refresh/i.test(html1))} auth_form=${yn(/name=["']?authkey|id=["']?authkey/i.test(html1))} error_page=${yn(/не найден|not found|доступ/i.test(html1))}`);
  log(`step1: marker location_replace=${yn(/location\.replace/.test(html1))} planner_v2=${yn(/planner_v2/.test(html1))} project_class=${yn(/\$Project|DATA_FLOORS/.test(html1))} script_count=${(html1.match(/<script/g) ?? []).length}`);
  // куда ведёт js-переход: только структура (без значений query)
  const jsLoc = /(?:window\.location|location\.href|location\.replace)\s*\(?["']([^"']+)["']/.exec(html1)?.[1] ?? "";
  if (jsLoc !== "") {
    const u = new URL(jsLoc, BASE_URL);
    log(`step1: js_redirect path=${u.pathname} query_keys=${[...u.searchParams.keys()].join(",") || "-"} has_oid_object=${yn(u.pathname.includes(`oid${objectId}`))}`);
  } else {
    log("step1: js_redirect none");
  }
  // статические части строк с "/planner" (значения/подстановки маскируются)
  const plannerStrings = [...html1.matchAll(/["']([^"']{0,120}planner[^"']{0,120})["']/g)].map((m) => m[1] ?? "");
  const masked = [...new Set(plannerStrings)].slice(0, 8).map((s) => s.replace(/\$\{[^}]*\}/g, "${…}").replace(/['"]?\s*\+\s*[^'"]+/g, " +…"));
  log(`step1: planner_strings=${masked.length ? masked.join(" | ") : "-"}`);
}

// Шаг 3 (только если был переход): свежий GET /planner/ без параметров —
// чей перечень теперь? (запрос считается в бюджете шага 2)
const res3 = await fetch(`${BASE_URL}/planner/`, {
  headers: { cookie: cookieHeader(session, "remplanner.ru"), "user-agent": USER_AGENT, referer: `${BASE_URL}/client/` },
  signal: AbortSignal.timeout(30_000),
});
const html3 = await res3.text();
const listing3 = parsePlanListing(html3);
log(`step3: status=${res3.status} plans_count=${listing3.plans.length} devplan_in_listing=${yn(listing3.plans.some((p) => p.plan_id === planId))}`);
log(`step3: session_cookie_names=${cookieNames()}`);
log(`step3: object_id_match=${yn((session.cookies as SessionCookie[]).find((c) => c.name === "object_id")?.value === objectId)} object_plan_id_eq=${yn((session.cookies as SessionCookie[]).find((c) => c.name === "object_plan_id")?.value === planId)}`);
log("done");
process.exit(0);
