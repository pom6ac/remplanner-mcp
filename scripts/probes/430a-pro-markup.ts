// 430a: PRO-аккаунт — тариф, свежесть бандла и разметка PRO-инструментов в UI.
// Этап 430 (разведка PRO-функций на PRO-тарифе), п.0 задания. Записей НА СЕРВЕР
// не делает: только клики по кнопкам панели (рабочая модель меняется — в конце
// reload без save) и проверка, открывает ли PRO-кнопка окно PRO.
//   1) auth_status (MCP, режим account) → tariff === "pro" — иначе СТОП;
//   2) project_open dev-объекта + render_plan + гард плана;
//   3) editor_status → global_version против офлайн-копий (268-app.js — старая,
//      429-app.js — копия этапа 429; FAIL по 268 — ожидаемый маркер устаревания);
//   4) обход ВСЕХ листов: дамп plannertool_* (ключ, заголовок, is_pro класс);
//      выборка ~20 ключей из PRO_EDITOR_KEYS по листам — у каждого факт:
//      класс is_pro снят (тариф PRO) или остался;
//   5) для ключей с ОСТАВШИМСя is_pro-классом — клик по кнопке (без клика по
//      комнате): открылось ли окно PRO (новые видимые modal-элементы), стал ли
//      инструмент активным; для ключей со снятым классом — до 6 контрольных
//      кликов: инструмент активируется без окна PRO;
//   6) reload страницы без save; sig dev-объекта до/после — OK (записей нет).
// ID — только из env (419 БЕЗОПАСНОСТЬ); контрольный проект — readonlyGuard.
//   REMPLANNER_PROBE_OBJECT_ID=… REMPLANNER_PROBE_PLAN_ID=… \
//   REMPLANNER_PROBE_READONLY_ID=… REMPLANNER_PROBE_READONLY_PLAN_ID=… \
//   REMPLANNER_PROBE_RUN_N=1 node scripts/probes/430a-pro-markup.ts run
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { closeBrowser } from "../../src/browser.ts";
import { buildServer } from "../../src/server.ts";
import { ServerContext } from "../../src/server/context.ts";
import { loadModel, type LoadedModel } from "../../src/api.ts";
import { gitRepoRoot } from "../../src/repo-root.ts";
import { PRO_EDITOR_KEYS } from "../../src/server/pro-editor-keys.generated.ts";
import type { EditorHandle } from "../../src/editor/adapter.ts";
import type { Page } from "playwright-core";
import { sig } from "./probe-sig.ts";
import { assertEditorPlanMatch, probeWriteEnv, readonlyGuard, readonlyRefPath } from "./probe-guard.ts";
import { clearFog, switchSheet, pickTool } from "./phase2-lib.ts";

/** Раскрыть свёрнутые группы субинструментов (data-target), чтобы скрытых кнопок не было. */
const expandAllGroups = (page: Page): Promise<number> => page.evaluate(() => {
  let n = 0;
  for (const o of Array.from(document.querySelectorAll("[data-target]")) as HTMLElement[]) {
    try { o.click(); n++; } catch { /* */ }
  }
  return n;
});
const gotoSheet = (page: Page, sheet: string): Promise<void> => switchSheet(page, sheet);

const ROOT_DIR = (): string => {
  const root = gitRepoRoot();
  if (!root) throw new Error("корень репо не найден (git недоступен) — пробы нельзя адресовать");
  return root;
};
const TMP = join(ROOT_DIR(), ".orca-reports", "tmp");
mkdirSync(TMP, { recursive: true });
setTimeout(() => { console.error("WATCHDOG"); process.exit(90); }, 20 * 60_000).unref();

const ctx = new ServerContext();
const server = buildServer(ctx);
const client = new Client({ name: "430a-pro-markup", version: "0.0.0" });
const [ta, tb] = InMemoryTransport.createLinkedPair();
await Promise.all([server.connect(tb), client.connect(ta)]);
type TextContent = { content: { type: string; text?: string }[] };
const text = (r: unknown): string => ((r as TextContent).content ?? []).map((c) => (c.type === "text" ? c.text : "")).join("");
const call = async (name: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> => {
  const res = await client.callTool({ name, arguments: args }, undefined, { timeout: 600_000 });
  if ((res as { isError?: boolean }).isError) throw new Error(`${name}: ${text(res).slice(0, 600)}`);
  return JSON.parse(text(res)) as Record<string, unknown>;
};

let exitCode = 0;
const check = (ok: boolean, msg: string): void => { console.log(`${ok ? "PASS" : "FAIL"}: ${msg}`); if (!ok) exitCode = 1; };
const editorOf = (): EditorHandle | null =>
  (ctx as unknown as { workspaceOrNull: { editorOrNull: () => EditorHandle | null } | null }).workspaceOrNull?.editorOrNull?.() ?? null;

/** Офлайн-копия бандла: window.global_version из первых байтов файла. */
const offlineVersion = (file: string): number | null => {
  const p = join(ROOT_DIR(), ".orca-reports", "tmp", file);
  if (!existsSync(p)) return null;
  const head = readFileSync(p, { encoding: "utf8" }).slice(0, 200);
  const m = /window\.global_version=(\d+)/.exec(head);
  return m ? Number(m[1]) : null;
};

type ToolInfo = { key: string; title: string; is_pro_class: boolean; group_is_pro: boolean; visible: boolean };

async function dumpTools(page: Page): Promise<ToolInfo[]> {
  return (await page.evaluate(() => {
    const out: ToolInfo[] = [];
    for (const el of Array.from(document.querySelectorAll('[id^="plannertool_"]')) as HTMLElement[]) {
      const group = el.closest(".tools_item, .subtools_item") as HTMLElement | null;
      out.push({
        key: el.id.replace(/^plannertool_/, ""),
        title: (el.getAttribute("title") ?? el.textContent ?? "").trim().slice(0, 80),
        is_pro_class: el.classList.contains("is_pro"),
        group_is_pro: !!(group && group.classList.contains("is_pro")),
        visible: !!el.offsetParent,
      });
    }
    return out;
  })) as ToolInfo[];
}

/** Список листов (кнопки навигации): класс .plan_<код> из data-plan. */
async function listSheets(page: Page): Promise<string[]> {
  return (await page.evaluate(() => {
    const out: string[] = [];
    for (const el of Array.from(document.querySelectorAll(".groups_navi_item")) as HTMLElement[]) {
      const cls = Array.from(el.classList).find((c) => c.startsWith("plan_"));
      const dp = el.getAttribute("data-plan") ?? "";
      out.push(dp || (cls ? cls.replace(/^plan_/, "") : ""));
    }
    return out.filter((s) => s && s !== "custom_");
  })) as string[];
}

/** Видимые modal-подобные элементы (для детекта окна PRO). */
const modalSnapshot = (page: Page): Promise<string[]> => page.evaluate(() => {
  const out: string[] = [];
  for (const el of Array.from(document.querySelectorAll('div[id], div[class*="modal" i], div[class*="window" i]')) as HTMLElement[]) {
    if (!el.offsetParent) continue;
    const id = el.id ?? "";
    const cls = el.className && typeof el.className === "string" ? el.className : "";
    if (/modal|window|restriction|pro_/i.test(id) || /modal|restriction/i.test(cls)) out.push(`${id || cls.slice(0, 40)}|${(el.textContent ?? "").trim().slice(0, 60)}`);
  }
  return [...new Set(out)].sort();
});

const toolState = (page: Page): Promise<string> => page.evaluate(() => `${String((window as any).tool)}|${String((window as any).tool_group)}`);

/** Выборка ~20 ключей по листам из PRO_EDITOR_KEYS (детерминированная). */
const SAMPLE_KEYS = [
  // штукатурка / изоляция (этап 429)
  "plaster_visual", "plaster_full", "plaster_visual_ceiling", "isolation_cotton", "isolation_penoplex", "isolation_membrane",
  // электрика и связь
  "cable", "wire_3_25", "electric_box", "electric_kup",
  // свет
  "led_strip", "surface_stripe", "line_light",
  // водоснабжение
  "water_pipe", "drainage_pipe", "waterspot_cold", "waterspot_collector",
  // покрытия и отделка
  "stoneware_wood", "mosaic", "wall_chalk_paint", "wall_clinker",
  // зоны, плинтусы, ниши
  "zone_floor", "zone_ceiling", "floor_molding_with_light", "ceiling_niche",
  // щиток (старшие тарифы) — маркер
  "shield",
];

const CLICK_PROBE_KEYS = ["plaster_visual", "isolation_cotton", "stoneware_wood", "led_strip", "wire_3_25", "zone_floor"];

let roGuard: Awaited<ReturnType<typeof readonlyGuard>> | null = null;
try {
  const ids = probeWriteEnv();
  roGuard = await readonlyGuard(ctx.session(), ids.readonlyId, ids.readonlyPlanId, readonlyRefPath(ids.readonlyId, ids.readonlyPlanId));
  await roGuard.assertUnchanged("before");

  // 1. Тариф (MCP, режим account)
  const auth = await call("auth_status", {}) as Record<string, unknown>;
  const tariff = String(auth["tariff"] ?? "unknown");
  check(tariff === "pro", `auth_status: tariff=${tariff} (ожидался pro) — ${tariff === "pro" ? "идём дальше" : "СТОП по заданию"}`);
  console.log(`auth_status: mode=${String(auth["mode"])}, projects_limit=${String(auth["projects_limit"])}`);
  if (tariff !== "pro") { await closeBrowser().catch(() => {}); process.exit(1); }

  // 2. Открытие dev-объекта
  const before: LoadedModel = await loadModel(ctx.session(), ids.objectId, ids.planId);
  await call("project_open", { object_id: ids.objectId, plan_id: ids.planId });
  await call("render_plan", {});
  await assertEditorPlanMatch(editorOf(), ids.planId);
  check(true, "открытие + render_plan + гард плана");
  const editor = editorOf();
  if (!editor) throw new Error("редактор не открыт");
  const page = editor.page;

  // 3. Свежесть бандла
  const st = await call("editor_status", {}) as { global_version?: unknown };
  const liveV = st["global_version"] === null || st["global_version"] === undefined ? null : Number(st["global_version"]);
  const v268 = offlineVersion("268-app.js");
  const v429 = offlineVersion("429-app.js");
  check(v268 !== null && liveV === v268, `свежесть офлайн-копии 268-app.js: editor_status global_version=${String(liveV)}, копия=${String(v268)}`);
  check(v429 !== null && liveV === v429, `свежесть офлайн-копии 429-app.js (этап 429): editor_status global_version=${String(liveV)}, копия=${String(v429)}`);

  // 4. Обход листов: дамп инструментов, PRO-разметка
  const sheets = await listSheets(page);
  console.log(`листов в навигации: ${sheets.length}: ${sheets.join(", ")}`);
  const bySheet: Record<string, ToolInfo[]> = {};
  const where: Record<string, { sheet: string; info: ToolInfo }> = {};
  for (const sheet of sheets) {
    try { await gotoSheet(page, sheet); } catch { continue; }
    await clearFog(page);
    await expandAllGroups(page);
    const tools = await dumpTools(page);
    bySheet[sheet] = tools;
    for (const t of tools) if (!where[t.key]) where[t.key] = { sheet, info: t };
  }
  writeFileSync(join(TMP, "430-markup-all.json"), JSON.stringify({ global_version: liveV, sheets: bySheet }, null, 1) + "\n");

  const total = Object.keys(where).length;
  const proMarked = Object.values(where).filter((w) => w.info.is_pro_class || w.info.group_is_pro).length;
  console.log(`уникальных plannertool_* в DOM: ${total}; с is_pro-классом: ${proMarked} (анонимный эталон 328: 727 из ~1699)`);

  // 5. Выборка ключей
  const sampleKeys = SAMPLE_KEYS.filter((k) => (PRO_EDITOR_KEYS as readonly string[]).includes(k));
  const markupReport: Record<string, unknown> = {};
  let proClassLeft = 0, proClassRemoved = 0, notInDom = 0;
  for (const key of sampleKeys) {
    const w = where[key];
    if (!w) { notInDom++; markupReport[key] = "нет в DOM"; console.log(`ключ ${key}: нет в DOM ни на одном листе`); continue; }
    const pro = w.info.is_pro_class || w.info.group_is_pro;
    if (pro) proClassLeft++; else proClassRemoved++;
    markupReport[key] = { sheet: w.sheet, is_pro_class: w.info.is_pro_class, group_is_pro: w.info.group_is_pro, visible: w.info.visible, title: w.info.title };
    console.log(`ключ ${key}: лист=${w.sheet}, is_pro_class=${w.info.is_pro_class}, group_is_pro=${w.info.group_is_pro}, видим=${w.info.visible} → ${pro ? "КЛАСС ОСТАЛСЯ" : "класс снят (PRO-тариф)"}`);
  }
  writeFileSync(join(TMP, "430-markup-sample.json"), JSON.stringify({ global_version: liveV, sample: markupReport }, null, 1) + "\n");
  check(notInDom === 0, `все ${sampleKeys.length} ключей выборки найдены в DOM (не найдено: ${notInDom})`);
  check(proClassLeft === 0, `is_pro-класс на PRO-аккаунте снят у всех ключей выборки (осталось: ${proClassLeft} из ${sampleKeys.length})`);

  // 6. Клик-проба: до 6 ключей — активация без окна PRO
  for (const key of CLICK_PROBE_KEYS.slice(0, 6)) {
    const w = where[key];
    if (!w) continue;
    await gotoSheet(page, w.sheet);
    await clearFog(page);
    const modBefore = await modalSnapshot(page);
    const toolBefore = await toolState(page);
    const clicked = await page.evaluate((k) => {
      const el: any = document.querySelector(`#plannertool_${k}`);
      if (!el) return "missing";
      const parent: any = el.closest(".subtools");
      if (parent && parent.id) { const opener: any = document.querySelector(`[data-target="${parent.id}"]`); opener?.click(); }
      el.click();
      return "ok";
    }, key);
    await page.waitForTimeout(1200);
    const modAfter = await modalSnapshot(page);
    const toolAfter = await toolState(page);
    const newModals = modAfter.filter((m) => !modBefore.includes(m));
    const activated = toolAfter.split("|")[0] === key;
    const proWindow = newModals.some((m) => /pro|верс/i.test(m));
    check(clicked === "ok" && !proWindow, `клик ${key}: новых PRO-окон нет (tool: ${toolBefore} → ${toolAfter}${newModals.length ? "; новые окна: " + newModals.join(" ;; ").slice(0, 200) : ""})`);
    await page.keyboard.press("Escape");
    await page.waitForTimeout(300);
  }

  // 7. Reload без save, сверка sig
  await page.reload({ waitUntil: "domcontentloaded", timeout: 60_000 });
  await page.waitForTimeout(6000);
  const after: LoadedModel = await loadModel(ctx.session(), ids.objectId, ids.planId);
  const same = sig(after.model) === sig(before.model);
  check(same, "sig dev-объекта после reload vs до (записей не было): " + (same ? "OK" : "РАСХОЖДЕНИЕ"));
  if (!same) exitCode = 1;
} catch (e) {
  console.error("ERROR:", String((e as Error).message).slice(0, 400));
  exitCode = 1;
} finally {
  if (roGuard !== null) {
    try { await roGuard.checkFinal("итог"); }
    catch (fe) { console.error("finally НЕ УДАЛСЯ:", String((fe as Error).message).slice(0, 300)); exitCode = 1; }
  }
  await closeBrowser().catch(() => {});
}
console.log("EXIT:", exitCode);
process.exit(exitCode);
