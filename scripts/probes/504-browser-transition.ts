// 504: разведка в браузере — штатный переход «открыть» из ЛК для аккаунтного
// проекта. Только GET-навигации (клик по ссылке /planner/oid<id>/). Печатаются
// ТОЛЬКО: список запросов (метод + путь с маскировкой значений query), имена
// cookies контекста и совпадения object_id/plan_id с запрошенной парой (да/нет),
// data-атрибуты страницы (совпадения да/нет). Значения cookies, authkey и
// прочие значения query наружу не идут.
// ID — только из env: REMPLANNER_PROBE_OBJECT_ID, REMPLANNER_PROBE_PLAN_ID.
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadSession, cookieHeader } from "../../src/session.ts";
import { STATE_PATH, BASE_URL } from "../../src/config.ts";
import { gitRepoRoot } from "../../src/repo-root.ts";
import { chromium } from "playwright-core";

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
const LOG = join(ROOT_DIR(), ".orca-reports/tmp", "504-browser-transition.log");
writeFileSync(LOG, `# 504 browser transition ${new Date().toISOString()} GET navigation only\n`);
const log = (s: string): void => {
  appendFileSync(LOG, s + "\n");
  console.log(s);
};
setTimeout(() => { console.error("WATCHDOG"); process.exit(90); }, 6 * 60_000).unref();
const yn = (b: boolean): string => (b ? "yes" : "no");

const session = loadSession(STATE_PATH);

const browser = await chromium.launch({ headless: true }).catch(() => null) ??
  await chromium.launch({ channel: "chrome", headless: true }).catch(() => null);
if (!browser) { console.error("браузер не запустился"); process.exit(1); }
try {
  const context = await browser.newContext({ serviceWorkers: "block" });
  const { parseSetCookie } = await import("../../src/http.ts");
  void parseSetCookie;
  const cookieArgs = (session.cookies as { name: string; value: string }[]).map((c) => ({
    name: c.name, value: c.value, domain: "remplanner.ru", path: "/",
  }));
  await context.addCookies(cookieArgs);

  // журнал запросов: метод + путь (значения query маскируются)
  const requests: string[] = [];
  context.on("request", (req) => {
    const u = new URL(req.url());
    if (u.hostname !== "remplanner.ru") return;
    requests.push(`${req.method()} ${u.pathname}${u.search ? `?keys=${[...u.searchParams.keys()].join("&")}` : ""}`);
  });
  // ответы с set-cookie: только имена cookies
  context.on("response", async (res) => {
    const u = new URL(res.url());
    if (u.hostname !== "remplanner.ru") return;
    const headers = (await res.headersArray().catch(() => [])) as Array<{ name: string; value: string }>;
    const names = headers.filter((h) => h.name.toLowerCase() === "set-cookie").map((h) => (h.value.split("=")[0] ?? "").trim());
    if (names.length > 0) requests.push(`set-cookie ${u.pathname}: ${names.sort().join(",")}`);
  });

  // Шаг 1: ЛК
  const page = await context.newPage();
  await page.goto(`${BASE_URL}/client/`, { waitUntil: "domcontentloaded", timeout: 60_000 });
  log(`step1: url=${new URL(page.url()).pathname} logged_in=${yn(await page.locator("#user_cabinet_objects").count() > 0)}`);

  // Шаг 2: клик по «открыть» dev-объекта
  const link = page.locator(`a.open[href*="oid${objectId}"]`).first();
  const linkCount = await page.locator(`a.open[href*="oid${objectId}"]`).count();
  log(`step2: dev_open_link_found=${yn(linkCount > 0)}`);
  if (linkCount > 0) {
    requests.length = 0;
    await Promise.all([
      page.waitForNavigation({ waitUntil: "domcontentloaded", timeout: 90_000 }).catch(() => {}),
      link.click(),
    ]);
    log(`step2: final_path=${new URL(page.url()).pathname} (query_keys=${[...new URL(page.url()).searchParams.keys()].join(",") || "-"})`);
    const dataObj = await page.locator("body[data-object-id]").getAttribute("data-object-id").catch(() => null);
    const dataPlan = await page.evaluate(() => document.body.getAttribute("data-plan_id")).catch(() => null);
    log(`step2: page_data_object_match=${yn(dataObj === objectId)} page_data_plan_match=${yn(dataPlan === planId)}`);
    log(`step2: requests_total=${requests.length}`);
    for (const r of requests.slice(0, 30)) log(`step2: req ${r}`);
    // cookies после: имена + совпадение пары
    const cookies = await context.cookies("https://remplanner.ru");
    const byName = new Map(cookies.map((c) => [c.name, c.value]));
    log(`step2: cookie_names=${cookies.map((c) => c.name).sort().join(",")}`);
    log(`step2: object_id_match=${yn(byName.get("object_id") === objectId)} object_plan_id_eq=${yn(byName.get("object_plan_id") === planId)}`);
    // Шаг 3: перечитать модель API теми же cookies (уже переключёнными?)
    const api = await page.evaluate(async (pair) => {
      const r = await fetch(`/setup/api/planner/?object_id=${pair[0]}&plan_id=${pair[1]}`, { headers: { accept: "application/json" } });
      const j = (await r.json()) as { object_id?: unknown; plan_id?: unknown };
      return `${String(j.object_id ?? "")}|${String(j.plan_id ?? "")}`;
    }, [objectId, planId]).catch(() => "error");
    log(`step3: api_echo_matches=${yn(api === `${objectId}|${planId}`)}`);
  }
} finally {
  await browser.close().catch(() => {});
}
log("done");
process.exit(0);
