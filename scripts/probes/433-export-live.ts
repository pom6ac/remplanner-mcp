// 437: живая проба экспорта после исправлений по ревью 436 (обновление пробы 433).
//   Сценарии (≤ 3 прогонов, лог .orca-reports/tmp/437-<k>.log):
//     №1) PDF всех листов БЕЗ sheets: листы по умолчанию включают профильные листы
//         старого фонда (radiators, water — предметы с props.plan={a}); страницы == листам;
//     №2) wall_move → СРАЗУ project_export_png без render_plan → модель СТРАНИЦЫ
//         отражает перенос (координаты стены в window.WALLS); undo → повторный
//         экспорт → координаты вернулись; (проверка по модели страницы, не по картинке);
//     №4) PDF с cover.title (sheets=[a]) → страниц = листов+1; PDF без cover → страниц
//         = листам (обложка не протекает); PNG → $Printer.hideLegends восстановлен 0;
//         PDF с cover.author без title → страниц = листов+1 (обложка создаётся);
//     №6) PNG листа water → window.plan === "water", активный пункт навигации
//         data-plan="waterplan" (старые имена); PNG листа a → window.plan === "a",
//         data-plan="init".
//   render_plan до экспортов НЕ вызывается (в 433 он маскировал находку №2).
//   Проверки файлов БЕЗ открытия PDF/PNG: сигнатура %PDF-, число страниц парсингом
//   /Type /Page, PNG — сигнатура \x89PNG + размеры из IHDR; bytes>0.
//   Экспорт не должен менять модель на сервере: canon-дифф до/после и vs бэкап-430;
//   допуск — только заглушки скатов *_slopes {exist:false} (решение координатора 430).
//   Записей в модель нет: project_save НЕ вызывается (правки №2 только undo-откат).
//   READONLY-гард контрольного проекта; ID — только из env.
//   REMPLANNER_PROBE_OBJECT_ID=… REMPLANNER_PROBE_PLAN_ID=… \
//   REMPLANNER_PROBE_READONLY_ID=… REMPLANNER_PROBE_READONLY_PLAN_ID=… \
//   node scripts/probes/433-export-live.ts run
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { closeBrowser } from "../../src/browser.ts";
import { buildServer } from "../../src/server.ts";
import { ServerContext } from "../../src/server/context.ts";
import { loadModel, type LoadedModel } from "../../src/api.ts";
import { gitRepoRoot } from "../../src/repo-root.ts";
import type { EditorHandle } from "../../src/editor/adapter.ts";
import type { Page } from "playwright-core";
import { canon } from "./probe-sig.ts";
import { assertEditorPlanMatch, probeWriteEnv, readonlyGuard, readonlyRefPath } from "./probe-guard.ts";

const ROOT = gitRepoRoot()!;
const TMP = join(ROOT, ".orca-reports", "tmp");
mkdirSync(TMP, { recursive: true });
setTimeout(() => { console.error("WATCHDOG"); process.exit(90); }, 45 * 60_000).unref();

const ctx = new ServerContext();
const server = buildServer(ctx);
const client = new Client({ name: "437-export-live", version: "0.0.0" });
const [ta, tb] = InMemoryTransport.createLinkedPair();
await Promise.all([server.connect(tb), client.connect(ta)]);
type TextContent = { content: { type: string; text?: string }[] };
const text = (r: unknown): string => ((r as TextContent).content ?? []).map((c) => (c.type === "text" ? c.text : "")).join("");
const call = async (name: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> => {
  const res = await client.callTool({ name, arguments: args }, undefined, { timeout: 600_000 });
  const body = text(res);
  if ((res as { isError?: boolean }).isError) throw new Error(`${name}: ${body.slice(0, 600)}`);
  return JSON.parse(body) as Record<string, unknown>;
};
const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
let exitCode = 0;
const check = (ok: boolean, msg: string): void => { console.log(`${ok ? "PASS" : "FAIL"}: ${msg}`); if (!ok) exitCode = 1; };
const editorOf = (): EditorHandle | null =>
  (ctx as unknown as { workspaceOrNull: { editorOrNull: () => EditorHandle | null } | null }).workspaceOrNull?.editorOrNull?.() ?? null;
const pageOf = (): Page => {
  const page = (editorOf() as unknown as { page?: Page } | null)?.page;
  if (!page) throw new Error("редактор не даёт страницу");
  return page;
};

/** Число страниц PDF парсингом объектов /Type /Page (не /Pages); файл НЕ открывается. */
function pdfPages(buf: Buffer): number | null {
  const matches = buf.toString("latin1").match(/\/Type\s*\/Page(?![sA-Za-z0-9_])/g);
  return matches && matches.length > 0 ? matches.length : null;
}

/** PNG: сигнатура + размеры из IHDR (файл НЕ открывается). */
function pngIhdr(buf: Buffer): { magic: boolean; width: number | null; height: number | null } {
  const magic = buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  if (magic && buf.length >= 33 && buf.subarray(buf.length - 8, buf.length - 4).toString("latin1") !== "IEND") return { magic, width: null, height: null };
  if (!magic || buf.length < 24 || buf.subarray(12, 16).toString("latin1") !== "IHDR") return { magic, width: null, height: null };
  return { magic, width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

/** Канон-дифф двух моделей (короткий список путей). */
function canonDiff(a: unknown, b: unknown, out: string[], path = "$", depth = 0): void {
  const as = JSON.stringify(a), bs = JSON.stringify(b);
  if (as === bs) return;
  if (depth >= 5 || as === undefined || bs === undefined) { out.push(`${path}`); return; }
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) out.push(`${path}: len ${a.length} → ${b.length}`);
    for (let i = 0; i < Math.max(a.length, b.length); i++) canonDiff(a[i], b[i], out, `${path}[${i}]`, depth + 1);
    return;
  }
  if (a && b && typeof a === "object" && typeof b === "object") {
    for (const k of [...new Set([...Object.keys(a as object), ...Object.keys(b as object)])].sort())
      canonDiff((a as any)[k], (b as any)[k], out, `${path}.${k}`, depth + 1);
    return;
  }
  out.push(`${path}`);
}

const readBuf = (res: Record<string, unknown>): Buffer =>
  res["path"] !== undefined ? readFileSync(String(res["path"])) : Buffer.alloc(0);

let roGuard: Awaited<ReturnType<typeof readonlyGuard>> | null = null;
try {
  const ids = probeWriteEnv();
  const backupPath = join(ROOT, ".orca-reports", `backup-${ids.objectId}-430.json`);
  if (!existsSync(backupPath)) { console.error("нет бэкапа-430 — СТОП"); process.exit(1); }
  const backup = JSON.parse(readFileSync(backupPath, "utf8")) as LoadedModel;
  const bm = backup.model as Record<string, unknown>;
  roGuard = await readonlyGuard(ctx.session(), ids.readonlyId, ids.readonlyPlanId, readonlyRefPath(ids.readonlyId, ids.readonlyPlanId));
  await roGuard.assertUnchanged("before");

  // sig (canon) модели сервера ДО экспортов
  const before: LoadedModel = await loadModel(ctx.session(), ids.objectId, ids.planId);

  // Открытие БЕЗ render_plan: экспорт обязан сам синхронизировать страницу (№2).
  // Гард плана — после первого экспорта (редактор открывается лениво).
  await call("project_open", { object_id: ids.objectId, plan_id: ids.planId });

  // === №1: PDF всех листов (без sheets) — старый фонд попадает в альбом ===
  console.log("=== №1: PDF всех листов (без sheets; умолчание по рабочей модели) ===");
  const pdf1 = await call("project_export_pdf", {}) as { path?: string; bytes?: number; pages?: number | null; sheets?: string[]; suggested_filename?: string };
  console.log(`ответ: path=${pdf1["path"]} bytes=${pdf1["bytes"]} pages=${pdf1["pages"]} sheets=${JSON.stringify(pdf1["sheets"])}`);
  const buf1 = readBuf(pdf1);
  const parsed1 = pdfPages(buf1);
  check(buf1.subarray(0, 5).toString("latin1") === "%PDF-", "№1: сигнатура %PDF- есть");
  check((pdf1["bytes"] ?? 0) > 10_000, `№1: bytes=${pdf1["bytes"]} > 10000`);
  // развёртки (projections) печатаются на НЕСКОЛЬКИХ страницах (addProjections):
  // ревью 443 (P:131) — неравенство >= принимало и ноль дополнительных страниц.
  // Для фиксированной модели развёртки занимают РОВНО 6 страниц (12-страничный
  // альбом при 6 листах; подтверждено координатором в 430/443, стабильно в
  // прогонах 433/437/445). Раскладка комнат — независимая проверка данных:
  // развёртки есть, только если есть комнаты с непустой edges_prs.
  const sheets1 = (pdf1["sheets"] ?? []) as string[];
  if (sheets1.includes("projections")) {
    const prsRooms = Object.values((before.model as { rooms2?: Record<string, { edges_prs?: unknown[] }> }).rooms2 ?? {})
      .filter((r) => Array.isArray(r.edges_prs) && r.edges_prs.length > 0).length;
    console.log(`комнат с раскладкой edges_prs: ${prsRooms}`);
    check(prsRooms > 0, `№1: в модели есть комнаты с раскладкой (данные развёрток): ${prsRooms}`);
    // addProjections пакует блоки по (room, mode) — до 3 блоков на страницу
    // (портрет); число страниц развёрток не выводится из модели офлайн, для
    // фиксированной модели оно равно 6 (см. выше)
    const expectedProjectionsPages = 6;
    check(parsed1 === sheets1.length + expectedProjectionsPages,
      `№1: страниц (${parsed1}) == листов (${sheets1.length}) + развёрток (${expectedProjectionsPages})`);
  } else {
    check(parsed1 !== null && sheets1.length > 0 && parsed1 === sheets1.length, `№1: страницы (${parsed1}) == числу листов (${sheets1.length}) — без обложки`);
  }
  check(sheets1.includes("radiators"), `№1: лист radiators выбран (старый фонд radiator_old): ${JSON.stringify(sheets1)}`);
  check(sheets1.includes("water"), `№1: лист water выбран (вводы воды): ${JSON.stringify(sheets1)}`);
  await assertEditorPlanMatch(editorOf(), ids.planId);
  check(true, "гард плана после первого экспорта (редактор открыт)");

  await delay(3000);

  // === №2: изменение стены → сразу PNG (без render_plan) → модель страницы отражает ===
  console.log("=== №2: wall_move → сразу project_export_png; страница отражает изменение; undo ===");
  const mg1 = await call("model_get", {}) as { walls?: Array<{ id?: string; site_id?: string; from?: [number, number]; to?: [number, number] }> | Record<string, { id?: string; site_id?: string; from?: [number, number]; to?: [number, number] }> };
  const wallList = Object.values(mg1.walls ?? {});
  const wallEntry = wallList.find((w) => typeof w.site_id === "string" && w.from && w.to && w.id);
  if (!wallEntry) {
    check(false, "№2: в модели нет стены с id/site_id и координатами — сценарий пропущен");
  } else {
    const wallKey = String(wallEntry.id);
    const siteId = String(wallEntry.site_id);
    const wallBefore = { from: wallEntry.from!, to: wallEntry.to! };
    const wallOf = (mg: { walls?: Array<{ id?: string; from?: [number, number]; to?: [number, number] }> | Record<string, { id?: string; from?: [number, number]; to?: [number, number] }> }) =>
      Object.values(mg.walls ?? {}).find((w) => w.id === wallKey);
    // координаты страницы (см) против компакта (мм) — сравнение с допуском 0.5 мм
    const pageWallCoord = async (): Promise<string> =>
      JSON.stringify(await pageOf().evaluate((sid: string) => {
        const wall = (window as unknown as { WALLS?: Record<string, { p1?: { x: number; y: number }; p2?: { x: number; y: number } }> }).WALLS?.[sid];
        return wall ? [wall.p1?.x, wall.p1?.y, wall.p2?.x, wall.p2?.y] : null;
      }, siteId));
    const compactCoord = (c: { from: [number, number]; to: [number, number] }): string =>
      JSON.stringify([c.from[0] / 10, c.from[1] / 10, c.to[0] / 10, c.to[1] / 10]);
    const near = (a: string, b: string): boolean => {
      const pa = JSON.parse(a) as number[], pb = JSON.parse(b) as number[];
      return pa.length === pb.length && pa.every((v, i) => Math.abs(v - (pb[i] ?? 0)) <= 0.05);
    };
    const beforePage = await pageWallCoord();
    check(near(beforePage, compactCoord(wallBefore)), `№2: страница до переноса совпадает с моделью (${beforePage})`);

    await call("wall_move", { wall_id: wallKey, offset_mm: 10 });
    const mg2 = await call("model_get", {}) as { walls?: Array<{ id?: string; from?: [number, number]; to?: [number, number] }> | Record<string, { id?: string; from?: [number, number]; to?: [number, number] }> };
    const movedW = wallOf(mg2)!;
    const moved = { from: movedW.from!, to: movedW.to! };
    check(!near(beforePage, compactCoord(moved)), "№2: wall_move действительно сдвинул стену");

    // экспорт БЕЗ render_plan — подготовка внутри инструмента обязана синхронизировать
    const png2 = await call("project_export_png", { sheet: "a" }) as { path?: string; bytes?: number; sheets?: string[]; png?: { width: number | null; height: number | null } };
    const ihdr2 = pngIhdr(readBuf(png2));
    check(ihdr2.magic && (ihdr2.width ?? 0) > 0 && (ihdr2.height ?? 0) > 0, `№2: PNG после wall_move целая картинка ${ihdr2.width}x${ihdr2.height}`);
    const afterPage = await pageWallCoord();
    check(near(afterPage, compactCoord(moved)),
      `№2: модель страницы отражает перенос стены (${beforePage} → ${afterPage})`);

    await delay(3000);

    // undo → экспорт → координаты вернулись
    await call("undo", {});
    const png2b = await call("project_export_png", { sheet: "a" }) as { path?: string; bytes?: number };
    check((png2b["bytes"] ?? 0) > 10_000, "№2: PNG после undo получен");
    const revertedPage = await pageWallCoord();
    check(near(revertedPage, compactCoord(wallBefore)), `№2: после undo модель страницы вернулась (${revertedPage})`);
    const mg3 = await call("model_get", {}) as { walls?: Array<{ id?: string; from?: [number, number]; to?: [number, number] }> | Record<string, { id?: string; from?: [number, number]; to?: [number, number] }> };
    const revertedW = wallOf(mg3)!;
    check(JSON.stringify([revertedW.from, revertedW.to]) === JSON.stringify([wallBefore.from, wallBefore.to]),
      "№2: рабочая модель после undo == исходной");
  }

  await delay(3000);

  // === №4: изоляция настроек $Printer между заказами ===
  console.log("=== №4: PDF cover → PDF без cover → PNG → hideLegends → PDF author-only ===");
  const pdf4a = await call("project_export_pdf", { sheets: ["a"], cover: { title: "Альбом 437" } }) as { path?: string; pages?: number | null; sheets?: string[] };
  const parsed4a = pdfPages(readBuf(pdf4a));
  check(parsed4a === ((pdf4a["sheets"] ?? []).length + 1), `№4: PDF с титулом: страниц ${parsed4a} = листов+обложка (${(pdf4a["sheets"] ?? []).length + 1})`);

  await delay(3000);

  const pdf4b = await call("project_export_pdf", { sheets: ["a"] }) as { path?: string; pages?: number | null; sheets?: string[] };
  const parsed4b = pdfPages(readBuf(pdf4b));
  check(parsed4b === (pdf4b["sheets"] ?? []).length, `№4: PDF без cover после PDF с cover: страниц ${parsed4b} = листов (${(pdf4b["sheets"] ?? []).length}) — обложка не протекает`);

  await delay(3000);

  await call("project_export_png", { sheet: "a" });
  const hideLegends = await pageOf().evaluate(() => (window as unknown as { $Printer?: { hideLegends?: number } }).$Printer?.hideLegends ?? null);
  check(hideLegends === 0, `№4: после PNG $Printer.hideLegends восстановлен (0), получено ${hideLegends}`);

  await delay(3000);

  const pdf4c = await call("project_export_pdf", { sheets: ["a"], cover: { author: "Только автор 437" } }) as { path?: string; pages?: number | null; sheets?: string[] };
  const parsed4c = pdfPages(readBuf(pdf4c));
  check(parsed4c === ((pdf4c["sheets"] ?? []).length + 1), `№4: PDF с author без title: страниц ${parsed4c} = листов+обложка (${(pdf4c["sheets"] ?? []).length + 1})`);

  await delay(3000);

  // === №6: PNG листа по старым именам навигации ===
  // 448: пара PNG water → PNG a повторяется REMPLANNER_PROBE_PNG_PAIRS раз
  // (по умолчанию 1, максимум 3): повторная подготовка PNG с листом на той же
  // странице после PNG water — именно здесь ревью 447 M1 ловило потерянный
  // клик (cookie waterplan → отложенный change_group из restore).
  const pngPairs = Math.min(Math.max(Number(process.env["REMPLANNER_PROBE_PNG_PAIRS"] ?? "1") || 1, 1), 3);
  console.log(`=== №6: PNG листа water → активный лист waterplan; PNG листа a → init (пар: ${pngPairs}) ===`);
  for (let pair = 1; pair <= pngPairs; pair++) {
    if (pair > 1) await delay(3000);
    const png6a = await call("project_export_png", { sheet: "water" }) as { path?: string; bytes?: number; sheets?: string[]; png?: { width: number | null; height: number | null } };
    const ihdr6a = pngIhdr(readBuf(png6a));
    check(ihdr6a.magic && (ihdr6a.width ?? 0) > 0, `№6/${pair}: PNG листа water целая картинка ${ihdr6a.width}x${ihdr6a.height}`);
    const plan6a = await pageOf().evaluate(() => String((window as unknown as { plan?: unknown }).plan));
    check(plan6a === "water", `№6/${pair}: активный лист страницы после переключения: ${plan6a} (ожидался water)`);
    const nav6a = await pageOf().evaluate(() => {
      const active = document.querySelector("#groups_navi_wrapper .groups_navi_item.active");
      return active instanceof HTMLElement ? active.dataset["plan"] ?? null : null;
    });
    check(nav6a === "waterplan", `№6/${pair}: активный пункт навигации data-plan=${nav6a} (ожидался waterplan — старое имя)`);

    await delay(3000);

    const png6b = await call("project_export_png", { sheet: "a" }) as { path?: string; bytes?: number; sheets?: string[] };
    const ihdr6b = pngIhdr(readBuf(png6b));
    check(ihdr6b.magic && (ihdr6b.width ?? 0) > 0, `№6/${pair}: PNG листа a целая картинка ${ihdr6b.width}x${ihdr6b.height}`);
    check(JSON.stringify(png6b["sheets"]) === JSON.stringify(["a"]), `№6/${pair}: ответ sheets=[a] (${JSON.stringify(png6b["sheets"])})`);
    const plan6b = await pageOf().evaluate(() => String((window as unknown as { plan?: unknown }).plan));
    check(plan6b === "a", `№6/${pair}: активный лист страницы: ${plan6b} (ожидался a)`);
    const nav6b = await pageOf().evaluate(() => {
      const active = document.querySelector("#groups_navi_wrapper .groups_navi_item.active");
      return active instanceof HTMLElement ? active.dataset["plan"] ?? null : null;
    });
    check(nav6b === "init", `№6/${pair}: активный пункт навигации data-plan=${nav6b} (ожидался init — старое имя)`);
  }

  // === Экспорт не меняет сервер: canon-дифф после и vs бэкап-430 ===
  await delay(3000);
  const after: LoadedModel = await loadModel(ctx.session(), ids.objectId, ids.planId);
  const diffsBeforeAfter: string[] = [];
  canonDiff(canon(before.model), canon(after.model), diffsBeforeAfter);
  check(diffsBeforeAfter.length === 0, `sig (canon) модели сервера до/после экспортов: расхождений ${diffsBeforeAfter.length}${diffsBeforeAfter.length ? " — " + diffsBeforeAfter.slice(0, 5).join(" | ") : ""}`);
  const diffsBackup: string[] = [];
  canonDiff(canon(bm), canon(after.model), diffsBackup);
  const other = diffsBackup.filter((d) => !/slopes/.test(d));
  console.log(`канон-дифф vs бэкап-430: всего ${diffsBackup.length}, скаты ${diffsBackup.length - other.length}, иное ${other.length}`);
  check(other.length === 0, "канон-дифф vs бэкап-430: иного (не скаты) нет — сервер не изменён (политика координатора 430)");
  if (other.length > 0) { console.log("  иное:", other.slice(0, 10).join(" | ")); exitCode = 1; }
} catch (e) {
  console.error("ERROR:", String((e as Error).message).slice(0, 400));
  exitCode = 1;
} finally {
  try { if (roGuard !== null) await roGuard.checkFinal("итог"); }
  catch (fe) { console.error("finally НЕ УДАЛСЯ:", String((fe as Error).message).slice(0, 300)); exitCode = 1; }
  await closeBrowser().catch(() => {});
}
console.log("EXIT:", exitCode);
process.exit(exitCode);
