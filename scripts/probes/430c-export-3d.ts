// 430c: экспорт для бригады (PDF/PNG — живые, DXF — по бандлу + попытка) и 3D-вид
// (этап 430, п.2–3) на dev-объекте PRO-аккаунта. Записей модели НЕТ: экспорт не
// меняет модель (проверка sig), 3D — отдельная страница /planner/visual/.
//   1) project_open + render_plan + гард плана; журнал сетевых запросов страницы;
//   2) PNG текущего листа: $Printer.png() (клиентский путь UI #save_as_png) →
//      download → .orca-reports/tmp/430-export-png-<n>.png;
//   3) PDF: выбор ОДНОГО листа в $Printer.plans (print только у текущего) →
//      $Printer.on() (путь UI #print-ok) → клиентский jsPDF-рендер → загрузка
//      чанков POST /setup/api/planner/pdf_file_api/ → GET /setup/api/planner/
//      pdf_download/ → .orca-reports/tmp/430-export-pdf-<n>.pdf|zip; факты
//      «пишет ли на сервер» — из журнала запросов;
//   4) reload без save → sig vs до (модель не изменилась);
//   5) 3D: page.goto /planner/visual/ → скриншоты (≤3) tmp/430-3d-*.png, глобалы
//      движка, программная установка камеры (page.evaluate) → скриншот.
// ID — только из env; READONLY-гард; ≤30 запросов/мин.
import { existsSync, mkdirSync, readFileSync, writeFileSync, createWriteStream } from "node:fs";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { closeBrowser } from "../../src/browser.ts";
import { buildServer } from "../../src/server.ts";
import { ServerContext } from "../../src/server/context.ts";
import { loadModel, type LoadedModel } from "../../src/api.ts";
import { gitRepoRoot } from "../../src/repo-root.ts";
import type { EditorHandle } from "../../src/editor/adapter.ts";
import type { Page } from "playwright-core";
import { sig } from "./probe-sig.ts";
import { assertEditorPlanMatch, probeWriteEnv, readonlyGuard, readonlyRefPath } from "./probe-guard.ts";

const ROOT = gitRepoRoot()!;
const TMP = join(ROOT, ".orca-reports", "tmp");
mkdirSync(TMP, { recursive: true });
setTimeout(() => { console.error("WATCHDOG"); process.exit(90); }, 40 * 60_000).unref();
const BASE = "https://remplanner.ru";

const ctx = new ServerContext();
const server = buildServer(ctx);
const client = new Client({ name: "430c-export-3d", version: "0.0.0" });
const [ta, tb] = InMemoryTransport.createLinkedPair();
await Promise.all([server.connect(tb), client.connect(ta)]);
type TextContent = { content: { type: string; text?: string }[] };
const text = (r: unknown): string => ((r as TextContent).content ?? []).map((c) => (c.type === "text" ? c.text : "")).join("");
const call = async (name: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> => {
  const res = await client.callTool({ name, arguments: args }, undefined, { timeout: 600_000 });
  if ((res as { isError?: boolean }).isError) throw new Error(`${name}: ${text(res).slice(0, 600)}`);
  return JSON.parse(text(res)) as Record<string, unknown>;
};
const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
let exitCode = 0;
const check = (ok: boolean, msg: string): void => { console.log(`${ok ? "PASS" : "FAIL"}: ${msg}`); if (!ok) exitCode = 1; };
const editorOf = (): EditorHandle | null =>
  (ctx as unknown as { workspaceOrNull: { editorOrNull: () => EditorHandle | null } | null }).workspaceOrNull?.editorOrNull?.() ?? null;

/** Журнал сетевых запросов: только /setup/api/ и загрузки файлов. */
type NetEntry = { method: string; url: string; status?: number; posted_bytes?: number };
function attachNet(page: Page, log: NetEntry[]): void {
  page.on("request", (req: import("playwright-core").Request) => {
    const u = req.url();
    if (!/\/setup\/api\//.test(u) && !/pdf_file_api|pdf_download/.test(u)) return;
    const body = req.postDataBuffer();
    log.push({ method: req.method(), url: u.split("?")[0]!, posted_bytes: body ? body.length : undefined });
  });
  page.on("response", (res: import("playwright-core").Response) => {
    const u = res.url();
    if (!/\/setup\/api\//.test(u) && !/pdf_file_api|pdf_download/.test(u)) return;
    const e = log.find((x) => x.url === u.split("?")[0] && x.status === undefined);
    if (e) e.status = res.status();
  });
}

let roGuard: Awaited<ReturnType<typeof readonlyGuard>> | null = null;
try {
  const ids = probeWriteEnv();
  roGuard = await readonlyGuard(ctx.session(), ids.readonlyId, ids.readonlyPlanId, readonlyRefPath(ids.readonlyId, ids.readonlyPlanId));
  const before: LoadedModel = await loadModel(ctx.session(), ids.objectId, ids.planId);
  await call("project_open", { object_id: ids.objectId, plan_id: ids.planId });
  await call("render_plan", {});
  await assertEditorPlanMatch(editorOf(), ids.planId);
  check(true, "открытие + render_plan + гард плана");
  const editor = editorOf();
  if (!editor) throw new Error("редактор не открыт");
  const page = editor.page;
  const net: NetEntry[] = [];
  attachNet(page, net);

  // --- PNG текущего листа (клиентский путь кнопки #save_as_png) ---
  console.log("=== PNG экспорт ===");
  let exportN = 0;
  const pngPath = join(TMP, `430-export-png-${++exportN}.png`);
  const dl = page.waitForEvent("download", { timeout: 180_000 });
  await page.evaluate(() => { (window as any).$Printer.png(); });
  try {
    const download = await dl;
    await download.saveAs(pngPath);
    const size = existsSync(pngPath) ? readFileSync(pngPath).length : 0;
    check(size > 10_000, `PNG экспорт: ${download.suggestedFilename()} → tmp/430-export-png-${exportN}.png (${size} байт)`);
  } catch (e) {
    check(false, `PNG экспорт: download не получен (${String((e as Error).message).slice(0, 120)})`);
  }
  console.log("сетевые записи к этому моменту:", JSON.stringify(net.slice(-6)));

  // --- PDF одного листа (клиентский рендер + сервер pdf_file_api/pdf_download) ---
  console.log("=== PDF экспорт (один лист) ===");
  const pdfLog: NetEntry[] = [];
  const dl2 = page.waitForEvent("download", { timeout: 300_000 }).catch(() => null);
  const pdfSetup = await page.evaluate(() => {
    const P: any = (window as any).$Printer;
    const cur = String((window as any).plan);
    let printed = 0;
    for (const pl of P.plans ?? []) {
      pl.print = pl.sys === cur;
      if (pl.print) printed++;
    }
    P.cover = "";
    P.author = "";
    return { current: cur, printed, plans: (P.plans ?? []).map((p: any) => `${p.sys}:${p.print ? 1 : 0}`) };
  });
  console.log("планы для PDF:", JSON.stringify(pdfSetup));
  await page.evaluate(() => { (window as any).$Printer.on(); });
  // ждём завершения: pdf_download запрос или download event (до 4 мин)
  const t0 = Date.now();
  let pdfDone = false;
  while (Date.now() - t0 < 240_000) {
    await delay(5000);
    if (net.some((x) => /pdf_download/.test(x.url) && x.status !== undefined)) { pdfDone = true; break; }
  }
  console.log("сетевые записи PDF-фазы:", JSON.stringify(net.filter((x) => /pdf/.test(x.url))));
  const dl2res = await dl2;
  if (dl2res) {
    const pdfPath = join(TMP, `430-export-pdf-${exportN++}`);
    await dl2res.saveAs(pdfPath);
    const size = existsSync(pdfPath) ? readFileSync(pdfPath).length : 0;
    check(size > 10_000, `PDF экспорт: ${dl2res.suggestedFilename()} → tmp/430-export-pdf-${exportN - 1} (${size} байт)`);
  } else {
    check(false, "PDF экспорт: download не получен за 4 мин");
  }
  const uploaded = net.filter((x) => /pdf_file_api/.test(x.url));
  const downloaded = net.filter((x) => /pdf_download/.test(x.url));
  console.log(`pdf_file_api (POST, запись на сервер): ${uploaded.length} запросов, байт: ${uploaded.reduce((s, x) => s + (x.posted_bytes ?? 0), 0)}; статусы: ${uploaded.map((x) => x.status).join(",")}`);
  console.log(`pdf_download (GET, чтение с сервера): ${downloaded.length} запросов; статусы: ${downloaded.map((x) => x.status).join(",")}`);
  check(pdfDone && downloaded.length > 0, "PDF: финальный файл получен с сервера (GET pdf_download)");

  // --- sig: модель не менялась ---
  await page.reload({ waitUntil: "domcontentloaded", timeout: 60_000 });
  await page.waitForTimeout(6000);
  const after: LoadedModel = await loadModel(ctx.session(), ids.objectId, ids.planId);
  const same = sig(after.model) === sig(before.model);
  check(same, "sig dev-объекта после экспортов vs до (экспорт модель не меняет): " + (same ? "OK" : "РАСХОЖДЕНИЕ"));
  if (!same) exitCode = 1;

  // --- 3D: отдельная страница /planner/visual/ ---
  console.log("=== 3D (/planner/visual/) ===");
  let shotN = 0;
  const shot = (name: string): string => join(TMP, `430-3d-${name}-${++shotN}.png`);
  try {
    const resp = await page.goto(`${BASE}/planner/visual/`, { waitUntil: "domcontentloaded", timeout: 90_000 });
    check(resp !== null && resp.status() === 200, `GET /planner/visual/: status=${resp ? resp.status() : "null"}`);
    await page.waitForTimeout(20_000);
    const p1 = shot("default");
    await page.screenshot({ path: p1, fullPage: false });
    console.log(`скриншот 1: tmp/430-3d-default-${shotN}.png (${existsSync(p1) ? readFileSync(p1).length : 0} байт)`);
    const globals = await page.evaluate(() => {
      const w = window as any;
      const keys = Object.keys(w).filter((k) => /camera|scene|render|three|visual|orbit/i.test(k));
      const info: Record<string, unknown> = { candidate_globals: keys.slice(0, 30) };
      const c = w.camera ?? w.CAMERA ?? w.visual?.camera ?? w.app?.camera;
      if (c && c.position) info.camera_position = { x: c.position?.x, y: c.position?.y, z: c.position?.z };
      if (w.THREE) info.three_version = w.THREE.REVISION ?? "present";
      const canvas = document.querySelector("canvas");
      info.canvas = canvas ? { w: canvas.width, h: canvas.height } : null;
      info.title = document.title;
      return info;
    });
    console.log("3D globals:", JSON.stringify(globals));
    writeFileSync(join(TMP, "430-3d-globals.json"), JSON.stringify(globals, null, 1) + "\n");
    // программная камера: повернуть/приблизить, если глобал найден
    const camMoved = await page.evaluate(() => {
      const w = window as any;
      const c = w.camera ?? w.CAMERA ?? w.visual?.camera ?? w.app?.camera ?? null;
      if (!c || !c.position) return "нет глобала камеры";
      try {
        const old = JSON.stringify({ x: c.position.x, y: c.position.y, z: c.position.z });
        if (typeof c.position.set === "function") c.position.set(c.position.x * 0.7, c.position.y * 0.7, c.position.z * 0.7);
        if (w.renderer && typeof w.renderer.render === "function" && w.scene) w.renderer.render(w.scene, c);
        return `moved: ${old} → ${JSON.stringify({ x: c.position.x, y: c.position.y, z: c.position.z })}`;
      } catch (e) { return `error: ${String(e).slice(0, 80)}`; }
    });
    console.log("программная камера:", camMoved);
    await page.waitForTimeout(3000);
    const p2 = shot("camera");
    await page.screenshot({ path: p2, fullPage: false });
    console.log(`скриншот 2: tmp/430-3d-camera-${shotN}.png (${existsSync(p2) ? readFileSync(p2).length : 0} байт)`);
  } catch (e) {
    check(false, `3D: ${String((e as Error).message).slice(0, 200)}`);
  }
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
