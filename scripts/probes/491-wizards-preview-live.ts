// 491 — живая проба мастеров автопостроения, ТОЛЬКО ЧТЕНИЕ (решение координатора
// по ревью 490: мастера — предпросмотр в отдельной одноразовой странице; применение
// удалено, пишущая проба 488 удалена из репо — git rm). Никаких записей: ни
// wall_add/item_add, ни project_save, ни восстановительных — бэкап и гард READONLY
// не нужны.
//
// Сценарий: независимый loadModel dev-объекта (sig до) → project_open →
// water_auto_build_preview → shield_auto_build_preview (если в dev-объекте есть
// предмет-щиток electric_shield*; нет — честный SKIP в отчёте) → независимый
// loadModel (sig после): sig до == sig после (никаких записей на сервер) →
// общая страница редактора MCP не открывалась и не менялась (editorOrNull null) →
// одноразовая страница закрыта (finally) → счётчик заблокированных записей
// одноразовой страницы (blocked_writes) доступен и сходится по обоим предпросмотрам.
//
//   ID проектов — только env; в логе — счётчики, типы, коды и длины id, без сырых тел.
//   ≤2 прогонов, лог .orca-reports/tmp/491-<k>.log; authkey-счётчик пробы — 0
//   (grep -c authkey по логу).
//   REMPLANNER_PROBE_OBJECT_ID=<dev-объект, см. оркестратор> REMPLANNER_PROBE_PLAN_ID=1 \
//   REMPLANNER_PROBE_RUN_N=1 node scripts/probes/491-wizards-preview-live.ts run
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { closeBrowser } from "../../src/browser.ts";
import { buildServer } from "../../src/server.ts";
import { ServerContext } from "../../src/server/context.ts";
import { loadModel } from "../../src/api.ts";
import { gitRepoRoot } from "../../src/repo-root.ts";
import { canon } from "./probe-sig.ts";
import type { Workspace } from "../../src/workspace.ts";

const ROOT_DIR = (): string => {
  const root = gitRepoRoot();
  if (!root) throw new Error("корень репо не найден (git недоступен) — пробы нельзя адресовать");
  return root;
};
const TMP = join(ROOT_DIR(), ".orca-reports", "tmp");
mkdirSync(TMP, { recursive: true });
setTimeout(() => { console.error("WATCHDOG"); process.exit(90); }, 30 * 60_000).unref();

const ctx = new ServerContext();
const server = buildServer(ctx);
const client = new Client({ name: "491-wizards-preview", version: "0.0.0" });
const [ta, tb] = InMemoryTransport.createLinkedPair();
await Promise.all([server.connect(tb), client.connect(ta)]);
type TextContent = { content: { type: string; text?: string }[] };
const text = (r: unknown): string => ((r as TextContent).content ?? []).map((c) => c.text ?? "").join("");
const call = async (name: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> => {
  const res = await client.callTool({ name, arguments: args }, undefined, { timeout: 600_000 });
  if ((res as { isError?: boolean }).isError) throw new Error(`${name}: ${errCode(text(res))}`);
  return JSON.parse(text(res)) as Record<string, unknown>;
};
const callLoose = async (name: string, args: Record<string, unknown> = {}): Promise<{ ok: boolean; payload: Record<string, unknown> | null; code: string }> => {
  const res = await client.callTool({ name, arguments: args }, undefined, { timeout: 600_000 });
  const body = text(res);
  const isError = (res as { isError?: boolean }).isError === true;
  let payload: Record<string, unknown> | null = null;
  try { payload = JSON.parse(body) as Record<string, unknown>; } catch { payload = null; }
  return { ok: !isError, payload, code: isError ? errCode(body) : "" };
};
/** Код ошибки MCP из текста ответа (иначе — фиксированная метка, без тела). */
const errCode = (body: string): string => {
  try {
    const p = JSON.parse(body) as { code?: unknown; error?: { code?: unknown } };
    const c = (p["code"] ?? (p["error"] as { code?: unknown } | undefined)?.["code"]) ?? null;
    return typeof c === "string" && c !== "" ? c : "MCP_ERROR";
  } catch {
    return "MCP_ERROR";
  }
};

const runN = process.env["REMPLANNER_PROBE_RUN_N"] ?? "";
if (!/^[12]$/.test(runN)) {
  console.error("нужен REMPLANNER_PROBE_RUN_N=1|2 — не больше двух прогонов, лог tmp/491-<k>.log по номеру");
  process.exit(1);
}
const OBJECT_ID = process.env["REMPLANNER_PROBE_OBJECT_ID"] ?? "";
const PLAN_ID = process.env["REMPLANNER_PROBE_PLAN_ID"] ?? "1";
if (!/^\d+$/.test(OBJECT_ID)) {
  console.error("нужен REMPLANNER_PROBE_OBJECT_ID=<dev-объект>");
  process.exit(1);
}

type AnyRec = Record<string, unknown>;
const itemsOf = (m: AnyRec): AnyRec => (m["items"] ?? {}) as AnyRec;

let exitCode = 0;
const check = (ok: boolean, msg: string): void => { console.log(`${ok ? "PASS" : "FAIL"}: ${msg}`); if (!ok) exitCode = 1; };
const wsOf = (): Workspace | null =>
  (ctx as unknown as { workspaceOrNull: Workspace | null }).workspaceOrNull ?? null;

console.log(`=== 491: предпросмотр мастеров, только чтение (dev-объект ${OBJECT_ID}, план ${PLAN_ID}, прогон ${runN}) ===`);

// sig dev-объекта ДО (независимое чтение, вне workspace)
const before = await loadModel(ctx.session(), OBJECT_ID, PLAN_ID);
const sigBefore = JSON.stringify(canon(before.model));
const shieldItemIds: string[] = [];
for (const [id, it] of Object.entries(itemsOf(before.model as AnyRec))) {
  if (String((it as AnyRec)["name"] ?? "").startsWith("electric_shield")) shieldItemIds.push(id);
}
console.log(`до: предметов ${Object.keys(itemsOf(before.model as AnyRec)).length}, записей щитка ${Object.keys((before.model as AnyRec)["shields"] ?? {}).length}, предметов-щитков ${shieldItemIds.length}`);

await call("project_open", { object_id: OBJECT_ID, plan_id: PLAN_ID });

// === 1) вода: предпросмотр (одноразовая страница) ===
console.log("=== 1) water_auto_build_preview (одноразовая страница) ===");
let waterBlocked = -1;
const water = await callLoose("water_auto_build_preview", { nodes: true, pipes: true });
if (!water.ok || !water.payload) {
  check(false, `water preview отказал: код=${water.code}`);
} else {
  const p = water.payload as AnyRec;
  const addedNodes = ((p["added_nodes"] ?? []) as AnyRec[]).length;
  const addedCollectors = ((p["added_collectors"] ?? []) as AnyRec[]).length;
  const addedPipes = ((p["added_pipes"] ?? []) as AnyRec[]).length;
  const removedItems = ((p["removed_items"] ?? []) as AnyRec[]).length;
  const removedPipes = ((p["removed_pipes"] ?? []) as AnyRec[]).length;
  const moved = ((p["moved_nodes"] ?? []) as AnyRec[]).length;
  const merged = ((p["merged_nodes"] ?? []) as AnyRec[]).length;
  waterBlocked = typeof p["blocked_writes"] === "number" ? (p["blocked_writes"] as number) : -1;
  console.log(`water preview: добавлено узлы=${addedNodes}, коллекторы=${addedCollectors}, трубы=${addedPipes}; удалено items=${removedItems}, pipes=${removedPipes}; перенесено=${moved}, объединено=${merged}; заблокировано записей=${waterBlocked}`);
  console.log(`water warnings: ${JSON.stringify(p["warnings"] ?? [])}`);
  const unexplained = ((p["unexplained"] ?? []) as AnyRec[]).length;
  const changedPipes = ((p["changed_pipes"] ?? []) as AnyRec[]).length;
  console.log(`water diff: изменено труб=${changedPipes}, необъяснённых изменений=${unexplained}`);
  // apply НЕТ: полей двухфазного протокола в ответе быть не должно
  check((p["preview_token"] ?? null) === null && (p["mode"] ?? null) === null, "вода: в ответе нет mode/preview_token (двухфазный протокол удалён)");
  check(String(p["message"] ?? "").includes("ПРЕДЛОЖЕНИЕ"), "вода: ответ — предложение (с подсказкой инструментов воспроизведения)");
  check(waterBlocked >= 0, "вода: счётчик заблокированных записей одноразовой страницы доступен");
  // 492 follow-up: сверять kind/closed/blocked сразу после каждого мастера, не суммой
  const statsAfterWater = wsOf()?.lastWizardPreview() ?? null;
  check(
    statsAfterWater !== null && statsAfterWater.kind === "water" && statsAfterWater.page_closed === true,
    `вода: одноразовая страница закрыта сразу после предпросмотра (${JSON.stringify(statsAfterWater ?? {})})`,
  );
  if (statsAfterWater !== null && waterBlocked >= 0) {
    check(statsAfterWater.blocked_writes === waterBlocked, `вода: blocked_writes сходится (${statsAfterWater.blocked_writes})`);
  }
}

// === 2) щиток: предпросмотр (только если в dev-объекте есть предмет-щиток) ===
console.log("=== 2) shield_auto_build_preview (одноразовая страница) ===");
let shieldBlocked = -1;
let shieldChecked = false;
if (shieldItemIds.length === 0) {
  console.log("SKIP: в dev-объекте нет предметов-щитков electric_shield* — shield preview на dev-объекте не проверяется (честно в отчёт)");
} else {
  shieldChecked = true;
  const shield = await callLoose("shield_auto_build_preview", { shield_id: shieldItemIds[0]! });
  if (!shield.ok || !shield.payload) {
    check(false, `shield preview отказал: код=${shield.code}`);
  } else {
    const p = shield.payload as AnyRec;
    const byType = (p["modules_by_type_after"] ?? {}) as AnyRec;
    const modulesTotal = Object.values(byType).reduce((n: number, v) => n + Number(v), 0);
    shieldBlocked = typeof p["blocked_writes"] === "number" ? (p["blocked_writes"] as number) : -1;
    console.log(`shield preview: will_delete=${p["will_delete"] === null ? "null (пуст)" : "непустой"}, создано модулей=${String(p["created_modules_total"])}, удалено=${String(p["removed_modules_total"])}, всего модулей после=${modulesTotal}, группы=${JSON.stringify(byType)}; заблокировано записей=${shieldBlocked}`);
    check((p["preview_token"] ?? null) === null && (p["mode"] ?? null) === null, "щиток: в ответе нет mode/preview_token (двухфазный протокол удалён)");
    check(String(p["message"] ?? "").includes("ЧЕРНОВИК"), "щиток: в ответе граница ответственности (черновик, не замена расчёта электропроектировщика)");
    check(shieldBlocked >= 0, "щиток: счётчик заблокированных записей одноразовой страницы доступен");
    // 492 follow-up: сверять kind/closed/blocked сразу после каждого мастера
    const statsAfterShield = wsOf()?.lastWizardPreview() ?? null;
    check(
      statsAfterShield !== null && statsAfterShield.kind === "shield" && statsAfterShield.page_closed === true,
      `щиток: одноразовая страница закрыта сразу после предпросмотра (${JSON.stringify(statsAfterShield ?? {})})`,
    );
    if (statsAfterShield !== null && shieldBlocked >= 0) {
      check(statsAfterShield.blocked_writes === shieldBlocked, `щиток: blocked_writes сходится (${statsAfterShield.blocked_writes})`);
    }
  }
}

// === 3) неизменность: сервер и общая страница ===
console.log("=== 3) ничего не записано, общая страница не менялась ===");
// общая страница редактора MCP: предпросмотр её не открывал (одноразовая страница
// живёт в своём контексте и закрывается в finally)
const sharedEditor = wsOf()?.editorOrNull() ?? null;
check(sharedEditor === null, `общая страница редактора MCP не открывалась предпросмотром (editorOrNull=${sharedEditor === null ? "null" : "открыт"})`);
// 492 follow-up: сумма счётчиков не сверяется (ложный FAIL при одном блоке) —
// kind/closed/blocked_writes сверены сразу после каждого мастера выше
// sig dev-объекта ПОСЛЕ (независимое чтение): никаких записей
const after = await loadModel(ctx.session(), OBJECT_ID, PLAN_ID);
const sigAfter = JSON.stringify(canon(after.model));
check(sigBefore === sigAfter, "sig dev-объекта до/после предпросмотров совпадает (никаких записей на сервер)");

await closeBrowser().catch(() => {});
console.log(`EXIT: ${exitCode}`);
process.exit(exitCode);
