// 430d: диагностика по итогам 430b/c (этап 430, продолжение).
//   Фаза A (запись с восстановлением): судьба живых записей plaster при save —
//     430b показал: клик создаёт живые записи в рабочей модели, но после
//     save/reopen остаются только заглушки {exist:false}. Снимаем ПОЛНЫЙ сырой
//     вид rooms2[rid].plasters/isolations/*_slopes до клика, после клика, после
//     save (рабочая модель) и после reopen (независимый loadModel); restore
//     remove_plaster; канон-дифф vs бэкап-430 (ожидание координатора: только
//     заглушки скатов {exist:false} — допустимо; иное — СТОП).
//   Фаза B (только чтение): 3D /planner/visual/ в headless — WebGL-контекст
//     (RENDERER), ошибки консоли, список скриптов, глобали камеры/сцены,
//     статистика пикселей canvas (доля фона, число цветов), скриншот
//     tmp/430-3d-fix-1.png (≤1 нового скриншота).
//   Фаза C (экспорт, ≤1 повтор): PDF с корректным диалогом печати —
//     $Printer.checkedPages=[n листа], allPlans=0 (бандл: on() сбрасывает print
//     и заполняет из checkedPages; 430c не задавал checkedPages → 0 запросов).
//     Ожидание pdf_download/download до 6 мин; файл в tmp/430-export-pdf-*.
// ID — только из env; READONLY-гард; сохранения не чаще раза в 5 с.
//   REMPLANNER_PROBE_OBJECT_ID=… REMPLANNER_PROBE_PLAN_ID=… \
//   REMPLANNER_PROBE_READONLY_ID=… REMPLANNER_PROBE_READONLY_PLAN_ID=… \
//   node scripts/probes/430d-persist-3d-pdf.ts run
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { closeBrowser } from "../../src/browser.ts";
import { buildServer } from "../../src/server.ts";
import { ServerContext } from "../../src/server/context.ts";
import { loadModel, type LoadedModel } from "../../src/api.ts";
import { gitRepoRoot } from "../../src/repo-root.ts";
import type { EditorHandle } from "../../src/editor/adapter.ts";
import { canon } from "./probe-sig.ts";
import { assertEditorPlanMatch, probeWriteEnv, readonlyGuard, readonlyRefPath } from "./probe-guard.ts";
import { clearFog, clickAt, escape, pickTool, switchSheet, BASE, type P } from "./phase2-lib.ts";

const ROOT = gitRepoRoot()!;
const TMP = join(ROOT, ".orca-reports", "tmp");
mkdirSync(TMP, { recursive: true });
setTimeout(() => { console.error("WATCHDOG"); process.exit(90); }, 45 * 60_000).unref();

const ctx = new ServerContext();
const server = buildServer(ctx);
const client = new Client({ name: "430d-persist-3d-pdf", version: "0.0.0" });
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

const DECOR_FIELDS = ["plasters", "isolations", "plasters_ceilings", "plasters_slopes", "isolations_slopes"] as const;

/** Полный сырой вид декор-полей комнат (без фильтрации) — для разбора формата. */
const decorRaw = (page: import("playwright-core").Page) => page.evaluate((FIELDS) => {
  const m: any = (window as any).project.copy("server");
  const rooms: Record<string, unknown> = {};
  for (const [rid, r] of Object.entries<any>(m.rooms2 ?? {})) {
    const rec: Record<string, unknown> = {};
    for (const f of FIELDS) if ((r as any)[f] !== undefined) rec[f] = (r as any)[f];
    rooms[rid] = rec;
  }
  return rooms;
}, DECOR_FIELDS);

const liveStat = (rooms: Record<string, any>): string => {
  const parts: string[] = [];
  for (const [rid, r] of Object.entries(rooms)) {
    for (const f of DECOR_FIELDS) {
      const v = r?.[f];
      if (v === undefined) continue;
      const arr = Array.isArray(v) ? v : Object.values(v);
      const live = arr.filter((e: any) => e && (e.exist || (e.parts && Object.keys(e.parts).length))).length;
      parts.push(`${rid}.${f}:${live}/${arr.length}`);
    }
  }
  return parts.join(" ") || "(пусто)";
};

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

/** Статистика пикселей canvas (без открытия картинок): доля фона #666, число цветов. */
const canvasStats = (page: import("playwright-core").Page) => page.evaluate(() => {
  const out: Record<string, unknown> = { canvases: [] as unknown[] };
  const list = [...document.querySelectorAll("canvas")];
  (out.canvases as unknown[]) = list.map((c) => ({ w: c.width, h: c.height }));
  const c = list.find((x) => x.width >= 300 && x.height >= 200) ?? list[0];
  if (!c) return { ...out, error: "нет canvas" };
  const gl = (c.getContext("webgl2") ?? c.getContext("webgl")) as WebGLRenderingContext | null;
  out.webgl = gl ? (() => {
    const dbg = gl.getExtension("WEBGL_debug_renderer_info");
    return {
      context: "yes",
      renderer: dbg ? String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL)) : String(gl.getParameter(gl.RENDERER)),
      vendor: dbg ? String(gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL)) : String(gl.getParameter(gl.VENDOR)),
    };
  })() : { context: "null" };
  try {
    const o = document.createElement("canvas");
    o.width = Math.min(c.width, 400); o.height = Math.min(c.height, 300);
    const g2 = o.getContext("2d")!;
    g2.drawImage(c, 0, 0, o.width, o.height);
    const d = g2.getImageData(0, 0, o.width, o.height).data;
    const colors = new Set<string>();
    let bg = 0, total = 0;
    for (let i = 0; i < d.length; i += 64) {
      const r = d[i]!, g = d[i + 1]!, b = d[i + 2]!, a = d[i + 3]!;
      total++;
      colors.add(`${r >> 4},${g >> 4},${b >> 4}`);
      if (a === 0) { bg++; continue; }
      if (Math.abs(r - 102) < 12 && Math.abs(g - 102) < 12 && Math.abs(b - 102) < 12) bg++;
    }
    out.pixels = { sampled: total, bgShare: +(bg / total).toFixed(3), distinctColors4bit: colors.size };
  } catch (e) { out.pixels = { error: String(e).slice(0, 120) }; }
  return out;
});

let roGuard: Awaited<ReturnType<typeof readonlyGuard>> | null = null;
const consoleErrors: string[] = [];
/** REMPLANNER_PROBE_PHASES — какие фазы выполнять (по умолчанию ABC; повторные прогоны: BC). */
const PHASES = process.env["REMPLANNER_PROBE_PHASES"] ?? "ABC";
const wantPhase = (p: string): boolean => PHASES.includes(p);
try {
  const ids = probeWriteEnv();
  const backupPath = join(ROOT, ".orca-reports", `backup-${ids.objectId}-430.json`);
  if (!existsSync(backupPath)) { console.error("нет бэкапа-430 — СТОП"); process.exit(1); }
  const backup = JSON.parse(readFileSync(backupPath, "utf8")) as LoadedModel;
  const bm = backup.model as Record<string, unknown>;
  roGuard = await readonlyGuard(ctx.session(), ids.readonlyId, ids.readonlyPlanId, readonlyRefPath(ids.readonlyId, ids.readonlyPlanId));
  await roGuard.assertUnchanged("before");

  await call("project_open", { object_id: ids.objectId, plan_id: ids.planId });
  await call("render_plan", {});
  await assertEditorPlanMatch(editorOf(), ids.planId);
  check(true, "открытие + render_plan + гард плана");
  const editor = editorOf();
  if (!editor) throw new Error("редактор не открыт");
  const page = editor.page;
  page.on("console", (m) => {
    if (m.type() === "error" || m.type() === "warning") consoleErrors.push(`${m.type()}: ${m.text().slice(0, 200)}`);
  });

  // === Фаза A: plaster persist ===
  console.log("=== Фаза A: plaster persist ===");
  if (!wantPhase("A")) console.log("пропущена (REMPLANNER_PROBE_PHASES=" + PHASES + ")");
  else {
  await switchSheet(page, "shtukaturka");
  await clearFog(page);
  const pick = await pickTool(page, "plaster_visual");
  if (pick !== "ok") throw new Error(`plaster_visual не выбран (${pick})`);
  const toolState = await page.evaluate(() => ({ tool: (window as any).tool, group: (window as any).tool_group }));
  console.log("tool после выбора:", JSON.stringify(toolState));

  const raw0 = await decorRaw(page);
  writeFileSync(join(TMP, "430d-working-0.json"), JSON.stringify(raw0, null, 1) + "\n");
  console.log("до клика (live/всего):", liveStat(raw0));

  // комната съёма — из бэкапа (как в 430b: центр комнаты)
  const roomEntry = Object.entries((bm["rooms2"] ?? {}) as Record<string, any>)
    .filter(([, r]) => r.role !== "balcony" && Array.isArray(r.polygon) && r.polygon.length >= 3)
    .map(([rid, r]) => ({ rid, poly: r.polygon as P[] }));
  if (roomEntry.length === 0) throw new Error("нет комнаты с полигоном");
  const centerClicks = await page.evaluate((rooms) => {
    void rooms; return null;
  }, roomEntry);
  void centerClicks;
  const chosen = roomEntry.reduce((a, b) => {
    const area = (p: P[]) => Math.abs(p.reduce((s, q, i, arr) => s + q.x * arr[(i + 1) % arr.length]!.y - arr[(i + 1) % arr.length]!.x * q.y, 0)) / 2;
    return area(b.poly) > area(a.poly) ? b : a;
  });
  const poly = chosen.poly;
  const xs = poly.map((p) => p.x), ys = poly.map((p) => p.y);
  const cx = (Math.min(...xs) + Math.max(...xs)) / 2, cy = (Math.min(...ys) + Math.max(...ys)) / 2;
  console.log(`клик центра: (${cx}, ${cy})`);
  await clickAt(page, { x: cx, y: cy });
  await escape(page);

  const raw1 = await decorRaw(page);
  writeFileSync(join(TMP, "430d-working-1.json"), JSON.stringify(raw1, null, 1) + "\n");
  console.log("после клика (live/всего):", liveStat(raw1));

  await roGuard.assertUnchanged("save:A");
  const r1 = await call("project_save", {}) as { verified?: boolean };
  console.log(`save (с plaster): verified=${String(r1["verified"])}`);
  if (!r1["verified"]) throw new Error("save не verified");
  const raw2 = await decorRaw(page);
  writeFileSync(join(TMP, "430d-working-2.json"), JSON.stringify(raw2, null, 1) + "\n");
  console.log("после save, рабочая модель (live/всего):", liveStat(raw2));

  await delay(5500);
  await call("project_open", { object_id: ids.objectId, plan_id: ids.planId });
  await assertEditorPlanMatch(editorOf(), ids.planId);
  const got: LoadedModel = await loadModel(ctx.session(), ids.objectId, ids.planId);
  const serverRooms: Record<string, any> = {};
  for (const [rid, r] of Object.entries((got.model["rooms2"] ?? {}) as Record<string, any>)) {
    const rec: Record<string, unknown> = {};
    for (const f of DECOR_FIELDS) if (r[f] !== undefined) rec[f] = r[f];
    serverRooms[rid] = rec;
  }
  writeFileSync(join(TMP, "430d-server-1.json"), JSON.stringify(serverRooms, null, 1) + "\n");
  const serverStat = liveStat(serverRooms);
  console.log("после reopen, сервер (live/всего):", serverStat);
  const hasLive = /:([1-9])/ .test(serverStat.split(" ").filter((s) => s.includes("plasters:") || s.includes("isolations:")).join(" "));
  check(hasLive, "живые записи plaster/isolation пережили save/reopen на сервере");
  const firstRoom = Object.keys(serverRooms)[0] ?? "";
  if (!hasLive) console.log("  → пример первой записи после reopen:", JSON.stringify((serverRooms[firstRoom] as any)?.["plasters"]?.[0])?.slice(0, 300));

  // restore
  await switchSheet(page, "shtukaturka");
  await clearFog(page);
  const rmPick = await pickTool(page, "remove_plaster");
  if (rmPick !== "ok") throw new Error(`remove_plaster недоступен (${rmPick})`);
  await clickAt(page, { x: cx, y: cy });
  await escape(page);
  const raw3 = await decorRaw(page);
  const restoredOk = !/plasters:[1-9]|isolations:[1-9]/.test(liveStat(raw3));
  check(restoredOk, `restore (remove_plaster): живых записей в рабочей модели нет (${liveStat(raw3)})`);
  if (!restoredOk) throw new Error("restore не удался — save восстановленного НЕ выполняется");
  await roGuard.assertUnchanged("restore-save:A");
  const r2 = await call("project_save", {}) as { verified?: boolean };
  console.log(`restore save: verified=${String(r2["verified"])}`);
  if (!r2["verified"]) throw new Error("restore save не verified");
  await delay(5500);
  await call("project_open", { object_id: ids.objectId, plan_id: ids.planId });
  const got2: LoadedModel = await loadModel(ctx.session(), ids.objectId, ids.planId);
  const diffs: string[] = [];
  canonDiff(canon(bm), canon(got2.model), diffs);
  const slopeStubs = diffs.filter((d) => /slopes/.test(d));
  const other = diffs.filter((d) => !/slopes/.test(d));
  console.log(`канон-дифф vs бэкап-430: всего ${diffs.length}, скаты ${slopeStubs.length}, иное ${other.length}`);
  for (const d of diffs.slice(0, 20)) console.log("  ", d);
  check(other.length === 0, "канон-дифф: кроме скатов расхождений нет (политика координатора)");
  if (other.length > 0) { console.error("СТОП по политике координатора: иное расхождение"); exitCode = 1; }
  }

  // === Фаза B: 3D ===
  console.log("=== Фаза B: 3D /planner/visual/ ===");
  if (!wantPhase("B")) console.log("пропущена (REMPLANNER_PROBE_PHASES=" + PHASES + ")");
  else try {
    const resp = await page.goto(`${BASE}/planner/visual/`, { waitUntil: "domcontentloaded", timeout: 90_000 });
    check(resp !== null && resp.status() === 200, `GET /planner/visual/: status=${resp ? resp.status() : "null"}`);
    await page.waitForTimeout(30_000);
    // выкачиваем бандлы visual-страницы для офлайн-разбора (п.3)
    const bundles = await page.evaluate(async () => {
      const urls = performance.getEntriesByType("resource").map((e) => e.name).filter((u) => /planner\.visual|render\.js|bundle1_51_2/.test(u));
      const out: Record<string, string> = {};
      for (const u of urls.slice(0, 6)) {
        try { const r = await fetch(u); if (r.ok) out[u.split("/").slice(-1)[0]!.split("?")[0]!] = await r.text(); } catch { /* игнор */ }
      }
      return out;
    });
    for (const [name, body] of Object.entries(bundles)) {
      writeFileSync(join(TMP, `430-visual-${name}`), body);
      console.log(`бандл сохранён: tmp/430-visual-${name} (${body.length} байт)`);
    }
    const netAll = await page.evaluate(() =>
      performance.getEntriesByType("resource").map((e) => `${e.name.split("?")[0]!.slice(-60)}`).filter((u) => /api\//.test(u)),
    );
    console.log(`сеть visual-страницы (api): ${netAll.length}`, JSON.stringify([...new Set(netAll)].slice(0, 12)));
    const scripts = await page.evaluate(() =>
      performance.getEntriesByType("resource").map((e) => e.name).filter((u) => /\.js/.test(u)).map((u) => u.split("/").slice(-1)[0]),
    );
    console.log("скрипты visual-страницы:", JSON.stringify([...new Set(scripts)]).slice(0, 900));
    const stats1 = await canvasStats(page);
    console.log("canvas-диагностика (до):", JSON.stringify(stats1));
    const camScan = await page.evaluate(() => {
      const found: Record<string, unknown> = {};
      for (const k of Object.getOwnPropertyNames(window)) {
        let v: any;
        try { v = (window as any)[k]; } catch { continue; }
        if (!v || typeof v !== "object") continue;
        if (v.isPerspectiveCamera || v.isOrthographicCamera) {
          found[k] = { pos: v.position && { x: +v.position.x.toFixed(1), y: +v.position.y.toFixed(1), z: +v.position.z.toFixed(1) }, type: v.isPerspectiveCamera ? "perspective" : "ortho" };
          continue;
        }
        if (v.isScene) found[k] = { scene: true, children: v.children ? v.children.length : 0 };
      }
      const w = window as any;
      found["global_visual_data_type"] = typeof w.global_visual_data;
      if (w.global_visual_data && typeof w.global_visual_data === "object") {
        found["global_visual_data_keys"] = Object.keys(w.global_visual_data).slice(0, 20);
      }
      found["visualGetRenderAsBlob"] = typeof w.visualGetRenderAsBlob;
      found["THREE"] = typeof w.THREE === "object" ? (w.THREE as any).REVISION ?? "object" : typeof w.THREE;
      return found;
    });
    console.log("глобали камеры/сцены:", JSON.stringify(camScan));
    // один новый скриншот 430-3d-fix-1
    const shotPath = join(TMP, "430-3d-fix-1.png");
    await page.screenshot({ path: shotPath, fullPage: false });
    console.log(`скриншот: tmp/430-3d-fix-1.png (${existsSync(shotPath) ? readFileSync(shotPath).length : 0} байт)`);
  } catch (e) {
    check(false, `3D: ${String((e as Error).message).slice(0, 200)}`);
  }

  // === Фаза C: PDF с корректным диалогом ===
  console.log("=== Фаза C: PDF (checkedPages) ===");
  if (!wantPhase("C")) console.log("пропущена (REMPLANNER_PROBE_PHASES=" + PHASES + ")");
  else {
  await page.goto(`${BASE}/planner/`, { waitUntil: "domcontentloaded", timeout: 90_000 });
  await page.waitForTimeout(12_000);
  await call("project_open", { object_id: ids.objectId, plan_id: ids.planId });
  await page.waitForTimeout(4000);
  const cur = await page.evaluate(() => String((window as any).plan));
  const pdfSetup = await page.evaluate((curPlan) => {
    const P: any = (window as any).$Printer;
    const target = (P.plans ?? []).find((p: any) => p.sys === curPlan);
    const n = target ? target.n : 1;
    P.allPlans = 0;
    P.checkedPages = [n];
    P.cover = ""; P.author = "";
    return { cur: curPlan, checkedPages: P.checkedPages };
  }, cur);
  console.log("настройка PDF:", JSON.stringify(pdfSetup));
  const dl = page.waitForEvent("download", { timeout: 360_000 }).catch(() => null);
  await page.evaluate(() => { (window as any).$Printer.on(); });
  const t0 = Date.now();
  let pdfSeen = false;
  while (Date.now() - t0 < 300_000) {
    await delay(5000);
    const seen = await page.evaluate(() => {
      const w = window as any;
      return { fog: w.$Fog && w.$Fog.visible === true, uploader: w.$Printer && w.$Printer.pdfUploader ? { file: w.$Printer.pdfUploader.file_name ?? null, total: w.$Printer.pdfUploader.total_size ?? null } : null };
    });
    if (seen.uploader && seen.uploader.file) console.log(`  uploader: file=${seen.uploader.file} total=${seen.uploader.total}`);
    const netUrls: string[] = await page.evaluate(() => performance.getEntriesByType("resource").map((e) => e.name).filter((u) => /pdf_file_api|pdf_download/.test(u)));
    if (netUrls.length) console.log(`  сеть pdf: ${netUrls.length} запросов`);
    if (netUrls.some((u) => /pdf_download/.test(u))) { pdfSeen = true; break; }
  }
  const dlRes = await dl;
  if (dlRes) {
    const p = join(TMP, "430-export-pdf-1");
    await dlRes.saveAs(p);
    const size = existsSync(p) ? readFileSync(p).length : 0;
    check(size > 10_000, `PDF экспорт: ${dlRes.suggestedFilename()} → tmp/430-export-pdf-1 (${size} байт)`);
  } else {
    check(false, `PDF экспорт: download не получен (pdf_download запрос${pdfSeen ? "" : " НЕ"} зафиксирован)`);
  }
  const pdfUrls: string[] = await page.evaluate(() => performance.getEntriesByType("resource").map((e) => e.name).filter((u) => /pdf_file_api|pdf_download/.test(u)));
  console.log(`сеть PDF-фазы (итог): ${pdfUrls.length} запросов; pdf_download: ${pdfUrls.filter((u) => /pdf_download/.test(u)).length}`);
  }

  // === Фаза D: 3D — состояние загрузчика, consoleCatcher, visualGetRenderAsBlob ===
  console.log("=== Фаза D: 3D-диагностика состояния ===");
  if (!wantPhase("D")) console.log("пропущена (REMPLANNER_PROBE_PHASES=" + PHASES + ")");
  else try {
    await page.goto(`${BASE}/planner/visual/`, { waitUntil: "domcontentloaded", timeout: 90_000 });
    await page.waitForTimeout(35_000);
    const diag = await page.evaluate(() => {
      const w = window as any;
      const out: Record<string, unknown> = {};
      out.bodyData = {
        object_id: document.body.getAttribute("data-object-id") ? "set" : "null",
        plan_id: document.body.getAttribute("data-plan_id") ? "set" : "null",
        save_id: document.body.getAttribute("data-save_id") ? "set" : "null",
      };
      out.paint_scene = !!document.querySelector("#paint_scene");
      const loader = document.querySelector("#loader, .loader, #rplanner_loader");
      out.loader = loader ? { text: (loader.textContent ?? "").slice(0, 120), visible: true } : null;
      out.modals = [...document.querySelectorAll("[class*=modal]")].filter((e) => (e as HTMLElement).offsetParent !== null).map((e) => (e.textContent ?? "").slice(0, 100)).slice(0, 5);
      out.consoleCatcher = (w.consoleCatcher_messages ?? []).slice(-8).map((m: unknown) => JSON.stringify(m).slice(0, 200));
      out.rplanner_sandbox = typeof w.rplanner_sandbox;
      return out;
    });
    console.log("состояние 3D:", JSON.stringify(diag).slice(0, 1600));
    // программный снимок через visualGetRenderAsBlob (путь ИИ-рендеров)
    const blobRes = await page.evaluate(async () => {
      const w = window as any;
      if (typeof w.visualGetRenderAsBlob !== "function") return { error: "нет visualGetRenderAsBlob" };
      try {
        const { blob } = await w.visualGetRenderAsBlob({ strWxH: "screen" });
        if (!blob) return { error: "blob=null" };
        const bmp = await createImageBitmap(blob);
        const c = document.createElement("canvas");
        c.width = Math.min(bmp.width, 400); c.height = Math.min(bmp.height, 300);
        const g = c.getContext("2d")!;
        g.drawImage(bmp, 0, 0, c.width, c.height);
        const d = g.getImageData(0, 0, c.width, c.height).data;
        const colors = new Set<string>();
        let bg = 0, total = 0;
        for (let i = 0; i < d.length; i += 64) {
          const r = d[i]!, gg = d[i + 1]!, b = d[i + 2]!;
          total++;
          colors.add(`${r >> 4},${gg >> 4},${b >> 4}`);
          if (Math.abs(r - 102) < 12 && Math.abs(gg - 102) < 12 && Math.abs(b - 102) < 12) bg++;
        }
        return { size: blob.size, type: blob.type, pixels: { sampled: total, bgShare: +(bg / total).toFixed(3), distinctColors4bit: colors.size } };
      } catch (e) { return { error: String(e).slice(0, 200) }; }
    });
    console.log("visualGetRenderAsBlob:", JSON.stringify(blobRes));
    // статус запроса setup/api/visual/
    const visReq: string[] = await page.evaluate(() => {
      const out: string[] = [];
      for (const e of performance.getEntriesByType("resource")) {
        if (/api\/visual/.test(e.name)) out.push(`${e.name.split("?")[0]} dur=${Math.round(e.duration)}ms size=${(e as PerformanceResourceTiming).transferSize}`);
      }
      return out;
    });
    console.log("запросы api/visual:", JSON.stringify(visReq));
  } catch (e) {
    check(false, `3D-диагностика: ${String((e as Error).message).slice(0, 200)}`);
  }

  // === Фаза E: живой гейт PRO на тарифе pro (pipe_add, без save) ===
  console.log("=== Фаза E: гейт pipe_add на тарифе pro ===");
  if (!wantPhase("E")) console.log("пропущена (REMPLANNER_PROBE_PHASES=" + PHASES + ")");
  else try {
    await call("project_open", { object_id: ids.objectId, plan_id: ids.planId });
    const base: LoadedModel = await loadModel(ctx.session(), ids.objectId, ids.planId);
    const items = (base.model["items"] ?? {}) as Record<string, { name?: string; pc?: { x: number; y: number } }>;
    const colEntry = Object.entries(items).find(([, it]) => it.name === "water_column_cold" && it.pc);
    if (!colEntry) throw new Error("в dev-объекте нет water_column_cold с pc — проба гейта невозможна");
    const [colId, col] = colEntry;
    const node = { x: Math.round((col.pc?.x ?? 0) + 300), y: Math.round(col.pc?.y ?? 0) };
    console.log(`стояк найден (id в журнале пробы), узел трубы (${node.x}, ${node.y})`);
    const added = await call("pipe_add", { kind: "water", path: [{ item_id: colId }, node] }) as { site_id?: string; type?: string };
    console.log(`pipe_add: site_id=${String(added["site_id"])} type=${String(added["type"])} — гейт пропустил (NOT_AVAILABLE_ON_TARIFF нет)`);
    const mid: LoadedModel = await loadModel(ctx.session(), ids.objectId, ids.planId);
    void mid;
    // pipes в рабочей модели MCP не видны по GET (мутация не сохранена) — проверяем через model_get (compact: pipes)
    const got = await call("model_get", {}) as { pipes?: Array<{ type?: string }> };
    const nPipes = (got["pipes"] as unknown[] | undefined)?.length ?? 0;
    check(nPipes > 0, `pipe_add создал трубу в рабочей модели (model_get pipes: ${nPipes})`);
    check(String(added["type"]) === "water_pipe", `pipe_add: type=${String(added["type"])} (ожидался water_pipe)`);
    await call("pipe_delete", { pipe_id: String(added["site_id"]) });
    const afterDel = await call("model_get", {}) as { pipes?: unknown[] };
    const nAfter = (afterDel["pipes"] as unknown[] | undefined)?.length ?? 0;
    check(nAfter === 0, `pipe_delete удалил трубу (model_get pipes: ${nAfter}) — восстановление без save`);
    const fin: LoadedModel = await loadModel(ctx.session(), ids.objectId, ids.planId);
    const diffsE: string[] = [];
    canonDiff(canon(bm), canon(fin.model), diffsE);
    const otherE = diffsE.filter((d) => !/slopes/.test(d));
    check(otherE.length === 0, `сервер не изменён (канон-дифф vs бэкап-430: иного ${otherE.length}, всего ${diffsE.length})`);
    if (otherE.length > 0) exitCode = 1;
  } catch (e) {
    check(false, `фаза E: ${String((e as Error).message).slice(0, 300)}`);
  }

  // модель не менялась от фаз B/C (фаза A уже сверена)
  const got3: LoadedModel = await loadModel(ctx.session(), ids.objectId, ids.planId);
  const diffs3: string[] = [];
  canonDiff(canon(bm), canon(got3.model), diffs3);
  const other3 = diffs3.filter((d) => !/slopes/.test(d));
  check(other3.length === 0, `итоговый канон-дифф vs бэкап-430: иного (не скаты) нет (${diffs3.length} всего)`);
  if (other3.length > 0) { console.log("  иное:", diffs3.filter((d) => !/slopes/.test(d)).slice(0, 10).join(" | ")); exitCode = 1; }
} catch (e) {
  console.error("ERROR:", String((e as Error).message).slice(0, 400));
  exitCode = 1;
} finally {
  console.log(`ошибки консоли страницы (итого ${consoleErrors.length}):`);
  for (const e of consoleErrors.slice(0, 20)) console.log("  ", e);
  try { if (roGuard !== null) await roGuard.checkFinal("итог"); }
  catch (fe) { console.error("finally НЕ УДАЛСЯ:", String((fe as Error).message).slice(0, 300)); exitCode = 1; }
  await closeBrowser().catch(() => {});
}
console.log("EXIT:", exitCode);
process.exit(exitCode);
