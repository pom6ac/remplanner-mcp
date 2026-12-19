// Живая проба 3D-страницы remplanner (/planner/visual/) — разведка для будущего
// инструмента render_3d. Только чтение, кроме этапа --allow-write: запись ТОЛЬКО
// в dev-проект 7887657 по схеме копия → запись → проверка → восстановление.
//
// Что проверяет:
//  1) URL 3D-вида и откуда страница берёт object_id/plan_id (cookie, не query);
//  2) элемент сцены (canvas, id/класс, WebGL-контекст) и время готовности к снимку;
//  3) способы снимка (page.screenshot / canvas.toDataURL / visualGetRenderAsBlob)
//     и набор флагов headless Chrome, при которых WebGL-сцена вообще рисуется;
//  4) управление ракурсом из JS (localStorage камеры, select камеры, тур-режим);
//  5) что показывает 3D-страница: сохранённое на сервере состояние или правки
//     MCP-сессии до сохранения (item_add → снимок → project_save → снимок).
//
// Запуск:
//   node scripts/probes/3d-visual.ts                 # только чтение
//   node scripts/probes/3d-visual.ts --allow-write   # + этап «сохранённое/несохранённое»
//
// Сессия аккаунта берётся из ~/.remplanner-mcp/state.json (без повторного входа).
// Снимки и JSON-сводка: .orca-reports/3d-*.png, .orca-reports/3d-probe.json.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { inflateSync } from "node:zlib";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import { BASE_URL, BROWSER_TIMEOUT_MS, STATE_PATH } from "../../src/config.ts";
import { loadSession, effectiveCookieValue, type SessionCookie, type SessionState } from "../../src/session.ts";
import { loadModel, saveModel, switchSessionObject } from "../../src/api.ts";
import { chromeCandidates } from "../../src/browser.ts";
import { loadCachedTools, toToolEntry } from "../../src/catalog.ts";
import { Workspace } from "../../src/workspace.ts";
import { openEditor } from "../../src/editor/adapter.ts";
import { addItem, deleteItem } from "../../src/model/items.ts";

// ---------- константы пробы ----------
const WRITE_OBJECT = "7887657"; // dev-площадка MCP: писать можно (задача)
const WRITE_PLAN = "1001798";
const READ_OBJECT = "7937088"; // эталонный проект только для чтения (без записи)
const ITEM_NAME = "sofa_double"; // 140×80×85 см — крупный и заметный в 3D
const CATALOG_VERSION = "757";
const OUT_DIR = ".orca-reports";
const TMP_DIR = ".orca-reports/tmp/3d";
const ALLOW_WRITE = process.argv.includes("--allow-write");
const WRITE_ONLY = process.argv.includes("--write-only");

// ---------- PNG без зависимостей ----------
type Img = { w: number; h: number; px: Uint8Array };

export function decodePng(buf: Buffer): Img {
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error("not png");
  let off = 8;
  let w = 0, h = 0, bitDepth = 0, colorType = 0;
  const idat: Buffer[] = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString("latin1", off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === "IHDR") {
      w = data.readUInt32BE(0); h = data.readUInt32BE(4);
      bitDepth = data[8]!; colorType = data[9]!;
    } else if (type === "IDAT") idat.push(data);
    else if (type === "IEND") break;
    off += 12 + len;
  }
  if (bitDepth !== 8) throw new Error(`bitDepth ${bitDepth}`);
  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 0 ? 1 : colorType === 4 ? 2 : -1;
  if (bpp < 0) throw new Error(`colorType ${colorType}`);
  const raw = inflateSync(Buffer.concat(idat));
  const stride = w * bpp;
  const out = new Uint8Array(w * h * 4);
  const prev = new Uint8Array(stride);
  const cur = new Uint8Array(stride);
  let pos = 0;
  for (let y = 0; y < h; y++) {
    const filter = raw[pos++]!;
    for (let x = 0; x < stride; x++) {
      const v = raw[pos++]!;
      const a = x >= bpp ? cur[x - bpp]! : 0;
      const b = prev[x]!;
      const c = x >= bpp ? prev[x - bpp]! : 0;
      let r: number;
      switch (filter) {
        case 0: r = v; break;
        case 1: r = v + a; break;
        case 2: r = v + b; break;
        case 3: r = v + ((a + b) >> 1); break;
        case 4: {
          const p = a + b - c;
          const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
          r = v + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
          break;
        }
        default: throw new Error(`filter ${filter}`);
      }
      cur[x] = r & 0xff;
    }
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      if (bpp >= 3) { out[i] = cur[x * bpp]!; out[i + 1] = cur[x * bpp + 1]!; out[i + 2] = cur[x * bpp + 2]!; }
      else { out[i] = out[i + 1] = out[i + 2] = cur[x * bpp]!; }
      out[i + 3] = bpp === 4 ? cur[x * bpp + 3]! : bpp === 2 ? cur[x * bpp + 1]! : 255;
    }
    prev.set(cur);
  }
  return { w, h, px: out };
}

function uniqueColors(img: Img, rect?: { x: number; y: number; w: number; h: number }): number {
  const r = rect ?? { x: 0, y: 0, w: img.w, h: img.h };
  const s = new Set<number>();
  for (let y = r.y; y < Math.min(img.h, r.y + r.h); y++)
    for (let x = r.x; x < Math.min(img.w, r.x + r.w); x++) {
      const i = (y * img.w + x) * 4;
      s.add((img.px[i]! << 16) | (img.px[i + 1]! << 8) | img.px[i + 2]!);
    }
  return s.size;
}

function changedShare(a: Img, b: Img, threshold = 30): number {
  if (a.w !== b.w || a.h !== b.h) return 1;
  let changed = 0;
  for (let i = 0; i < a.px.length; i += 4) {
    const d = Math.abs(a.px[i]! - b.px[i]!) + Math.abs(a.px[i + 1]! - b.px[i + 1]!) + Math.abs(a.px[i + 2]! - b.px[i + 2]!);
    if (d > threshold) changed++;
  }
  return +(changed / (a.w * a.h)).toFixed(5);
}

/** Статистика по сцене: вся картинка и центральное окно (там, где 3D, а не UI). */
function shotStats(path: string): { path: string; bytes: number; width: number; height: number; unique_colors: number; center_unique_colors: number } {
  const buf = readFileSync(path);
  const img = decodePng(buf);
  return {
    path,
    bytes: buf.length,
    width: img.w,
    height: img.h,
    unique_colors: uniqueColors(img),
    center_unique_colors: uniqueColors(img, { x: Math.round(img.w / 2) - 150, y: 300, w: 300, h: 300 }),
  };
}

// ---------- сессия и браузер ----------
const EXE = chromeCandidates()[0];
if (!EXE) throw new Error("Chrome не найден: задайте REMPLANNER_BROWSER");
const session = loadSession(STATE_PATH);

function cookieArgs(cookies: SessionCookie[]) {
  return cookies
    .filter((c) => c.domain.endsWith("remplanner.ru"))
    .map((c) => ({ name: c.name, value: c.value, domain: c.domain, path: c.path || "/" }));
}

type VisualPage = {
  context: BrowserContext;
  page: Page;
  errors: string[];
  blockedWrites: { n: number };
  payloads: { save_id: string | null; plan_id: number | null; has_item: boolean; bytes: number }[];
  counts: string[];
};

/**
 * Страница /planner/visual/ в отдельном контексте с cookies сессии.
 * patchMissingBalconyDoor: в 7887657 есть проём window_door без объекта balconyDoor,
 * на котором движок 3D падает (см. отчёт); патч убирает ТОЛЬКО этот проём из ответа
 * visual API в браузере — сервер не меняется. Нужен, чтобы проверить видимость предмета.
 * Запись visual (POST /setup/api/visual/save/) блокируется во всех контекстах пробы.
 */
async function openVisual(browser: Browser, cookies: SessionCookie[], opts: { patchMissingBalconyDoor?: boolean; itemId?: string | null } = {}): Promise<VisualPage> {
  const context = await browser.newContext({ viewport: { width: 1600, height: 1000 }, locale: "ru-RU" });
  await context.addCookies(cookieArgs(cookies));
  const errors: string[] = [];
  const blockedWrites = { n: 0 };
  const payloads: VisualPage["payloads"] = [];
  const counts: string[] = [];

  await context.route("**/setup/api/visual/**", async (route) => {
    const req = route.request();
    if (req.method() !== "POST") return route.continue();
    const resp = await route.fetch();
    const body = await resp.text();
    let outBody = body;
    try {
      const j = JSON.parse(body) as { save_id?: unknown; plan_id?: unknown; data?: string };
      payloads.push({
        save_id: j.save_id === undefined ? null : String(j.save_id),
        plan_id: typeof j.plan_id === "number" ? j.plan_id : null,
        has_item: typeof j.data === "string" && opts.itemId ? j.data.includes(opts.itemId) : false,
        bytes: body.length,
      });
      if (opts.patchMissingBalconyDoor && typeof j.data === "string") {
        const data = JSON.parse(j.data) as { walls?: Record<string, { holes?: Record<string, { type?: string }> }> };
        let removed = 0;
        for (const wall of Object.values(data.walls ?? {})) {
          for (const [hid, hole] of Object.entries(wall.holes ?? {})) {
            if (hole && hole.type === "window_door") { delete wall.holes![hid]; removed++; }
          }
        }
        if (removed > 0) outBody = JSON.stringify({ ...j, data: JSON.stringify(data) });
      }
    } catch {
      /* не JSON — отдаём как есть */
    }
    await route.fulfill({ response: resp, body: outBody });
  });
  // блокировка записи visual — регистрируется последней, поэтому срабатывает первой
  await context.route("**/setup/api/visual/save/**", (route) => { blockedWrites.n++; return route.abort(); });

  const page = await context.newPage();
  page.on("pageerror", (e) => errors.push(String(e.message).slice(0, 160)));
  page.on("console", (m) => {
    const t = m.text();
    if (/Комнаты:|Предметы интерьера:|Общее число моделей:|RPlanner3D v/.test(t)) counts.push(t.replace(/%c/g, "").trim().slice(0, 80));
  });
  await page.goto(`${BASE_URL}/planner/visual/`, { waitUntil: "domcontentloaded", timeout: BROWSER_TIMEOUT_MS * 2 });
  return { context, page, errors, blockedWrites, payloads, counts };
}

/** Ждём, пока в центре сцены появятся цвета: возвращает вехи времени и признак стабильности. */
async function waitScene(page: Page, timeoutMs = 45000): Promise<{ marks: { t: number; center: number }[]; ready: boolean }> {
  const t0 = Date.now();
  const marks: { t: number; center: number }[] = [];
  let stable = 0;
  while (Date.now() - t0 < timeoutMs) {
    await page.waitForTimeout(500);
    const img = decodePng(await page.screenshot({ animations: "disabled" }));
    const center = uniqueColors(img, { x: 650, y: 300, w: 300, h: 300 });
    marks.push({ t: Date.now() - t0, center });
    stable = center > 1000 && marks.at(-2)?.center === center ? stable + 1 : 0;
    if (stable >= 2) break;
  }
  return { marks, ready: stable >= 2 };
}

/** Снимок страницы: пишет PNG и возвращает статистику по тем же байтам (без повторного чтения файла). */
async function shot(page: Page, name: string): Promise<ReturnType<typeof shotStats>> {
  const buf = await page.screenshot({ animations: "disabled" });
  const path = `${OUT_DIR}/${name}`;
  writeFileSync(path, buf);
  const img = decodePng(buf);
  const st = {
    path,
    bytes: buf.length,
    width: img.w,
    height: img.h,
    unique_colors: uniqueColors(img),
    center_unique_colors: uniqueColors(img, { x: Math.round(img.w / 2) - 150, y: 300, w: 300, h: 300 }),
  };
  (results["artifacts"] as unknown[]).push(st);
  return st;
}

// ---------- этапы пробы ----------
const results: Record<string, unknown> = WRITE_ONLY && existsSync(`${OUT_DIR}/3d-probe.json`)
  ? (JSON.parse(readFileSync(`${OUT_DIR}/3d-probe.json`, "utf8")) as Record<string, unknown>)
  : { generated_at: new Date().toISOString(), allow_write: ALLOW_WRITE, artifacts: [] as unknown[] };
if (!Array.isArray(results["artifacts"])) results["artifacts"] = [];
results["allow_write"] = ALLOW_WRITE;

function keepShot(path: string): ReturnType<typeof shotStats> {
  const st = shotStats(path);
  (results["artifacts"] as unknown[]).push(st);
  return st;
}

async function main(): Promise<void> {
  mkdirSync(TMP_DIR, { recursive: true });
  const switchedWrite = await switchSessionObject(session, WRITE_OBJECT);
  const writeCookies = switchedWrite.cookies;
  const browserDefault = await chromium.launch({ executablePath: EXE, headless: true });
  try {
    if (!WRITE_ONLY) {
    // ===== 1. URL и источник object_id/plan_id =====
    {
      const v = await openVisual(browserDefault, writeCookies);
      // заведомо чужие query-параметры: если страница их слушает, object_id поменяется
      await v.page.goto(`${BASE_URL}/planner/visual/?object_id=7929344&plan_id=1084869`, { waitUntil: "domcontentloaded", timeout: BROWSER_TIMEOUT_MS * 2 });
      await v.page.waitForTimeout(2500);
      const attrs = await v.page.evaluate(() => ({
        object_id: document.body.getAttribute("data-object-id"),
        plan_id: document.body.getAttribute("data-plan_id"),
        has_canvas: !!document.querySelector("canvas"),
        visual_link: [...document.querySelectorAll("a")].map((a) => a.getAttribute("href")).filter((h) => h && h.includes("/planner/visual")).slice(0, 3),
      }));
      const payload = v.payloads.at(-1) ?? null;
      // ссылка на 3D-режим на странице редактора (только чтение HTML)
      const { fetchPlannerPage } = await import("../../src/api.ts");
      const plannerHtml = await fetchPlannerPage({ cookies: writeCookies, account: true }, WRITE_OBJECT, WRITE_PLAN);
      const visualLinks = [...new Set([...plannerHtml.matchAll(/href="([^"]*\/planner\/visual\/)"/g)].map((m) => m[1]))];
      results["url"] = {
        page_path: "/planner/visual/",
        query_ignored: attrs.object_id === WRITE_OBJECT,
        from_cookie: { object_id: attrs.object_id, plan_id: attrs.plan_id },
        visual_api: payload ? { save_id: payload.save_id, plan_id: payload.plan_id, bytes: payload.bytes } : null,
        canvas_present: attrs.has_canvas,
        link_on_planner_page: visualLinks,
        note: "object_id/plan_id страница берёт из cookies сессии (object_id, object_plan_id), query-параметры не влияют",
      };
      await v.context.close();
    }

    // ===== 2. элемент сцены и время готовности =====
    {
      const switched = await switchSessionObject(session, READ_OBJECT);
      const v = await openVisual(browserDefault, switched.cookies);
      const t0 = Date.now();
      const ready = await waitScene(v.page);
      const finalCenter = ready.marks.at(-1)?.center ?? 0;
      const firstAny = ready.marks.find((m) => m.center > 50) ?? null;
      const sceneOk = ready.marks.find((m) => m.center > 500) ?? null;
      const full = ready.marks.find((m) => m.center >= Math.max(1, finalCenter) * 0.95) ?? null;
      const element = await v.page.evaluate(() => {
        const c = document.querySelector("canvas") as HTMLCanvasElement;
        const gl = (c.getContext("webgl2") ?? c.getContext("webgl")) as WebGLRenderingContext | null;
        return {
          selector: "#paint_scene > canvas",
          id: c.id,
          class: c.className,
          width: c.width,
          height: c.height,
          client: { w: c.clientWidth, h: c.clientHeight },
          context: c.getContext("webgl2") ? "webgl2" : "webgl",
          preserve_drawing_buffer: gl ? gl.getContextAttributes()?.preserveDrawingBuffer : null,
          three_revision: (window as unknown as { __THREE__?: string }).__THREE__ ?? null,
        };
      });
      results["element"] = {
        ...element,
        ready: {
          first_colors_ms: firstAny?.t ?? null,
          scene_ms: sceneOk?.t ?? null,
          full_colors_ms: full?.t ?? null,
          final_center_unique_colors: finalCenter,
          total_ms: Date.now() - t0,
          marks: ready.marks.slice(-8),
        },
        console_counts: v.counts,
      };
      await shot(v.page, "3d-read-project.png");
      await v.context.close();
    }

    // ===== 3. способы снимка (page.screenshot vs canvas.toDataURL vs visualGetRenderAsBlob) =====
    {
      const switched = await switchSessionObject(session, READ_OBJECT);
      const v = await openVisual(browserDefault, switched.cookies);
      await v.page.waitForTimeout(9000);
      const pageStats = await shot(v.page, "3d-capture-page-screenshot.png");
      const dataUrl = await v.page.evaluate(() => (document.querySelector("canvas") as HTMLCanvasElement).toDataURL("image/png"));
      const duBuf = Buffer.from(dataUrl.split(",")[1] ?? "", "base64");
      const duPath = `${OUT_DIR}/3d-capture-toDataURL.png`;
      writeFileSync(duPath, duBuf);
      const duStats = keepShot(duPath);
      const apiCall = await v.page.evaluate(async () => {
        const fn = (window as unknown as { visualGetRenderAsBlob?: (a: unknown) => Promise<{ blob?: Blob }> }).visualGetRenderAsBlob;
        if (!fn) return { present: false };
        try {
          const res = await fn({ strWxH: "screen", format: "png" });
          const blob = res?.blob;
          if (!blob) return { present: true, ok: false, error: "no blob" };
          // сайт отдаёт JPEG даже при format:"png" — переводим в PNG для артефакта и подсчёта цветов
          const bmp = await createImageBitmap(blob);
          const canvas = new OffscreenCanvas(bmp.width, bmp.height);
          canvas.getContext("2d")!.drawImage(bmp, 0, 0);
          const png = await canvas.convertToBlob({ type: "image/png" });
          const dataUrl = await new Promise<string>((resolve) => {
            const fr = new FileReader();
            fr.onload = () => resolve(String(fr.result));
            fr.readAsDataURL(png);
          });
          return { present: true, ok: true, size: blob.size, type: blob.type, width: bmp.width, height: bmp.height, dataUrl };
        } catch (e) {
          return { present: true, ok: false, error: String(e).slice(0, 200) };
        }
      });
      let apiStats: Record<string, unknown> = { ...apiCall };
      if (apiCall.present && apiCall.ok && "dataUrl" in apiCall && typeof apiCall.dataUrl === "string") {
        const apiPath = `${OUT_DIR}/3d-capture-visual-api.png`;
        writeFileSync(apiPath, Buffer.from(apiCall.dataUrl.split(",")[1] ?? "", "base64"));
        apiStats = { present: true, ok: true, size: apiCall.size, mime_type: ("type" in apiCall ? apiCall.type : null), ...keepShot(apiPath) };
      } else {
        delete apiStats["dataUrl"];
      }
      results["capture"] = {
        page_screenshot: pageStats,
        canvas_to_data_url: { ...duStats, data_url_prefix_ok: dataUrl.startsWith("data:image/png;base64,") },
        visual_get_render_as_blob: apiStats,
      };
      await v.context.close();
    }

    // ===== 4. флаги headless Chrome (на эталонном проекте, только чтение) =====
    {
      const switched = await switchSessionObject(session, READ_OBJECT);
      const flagSets: { name: string; args: string[] }[] = [
        { name: "default", args: [] },
        { name: "swiftshader", args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"] },
        { name: "gl-angle-swiftshader", args: ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"] },
        { name: "disable-gpu", args: ["--disable-gpu", "--disable-software-rasterizer"] },
      ];
      const rows: unknown[] = [];
      for (const set of flagSets) {
        const b = await chromium.launch({ executablePath: EXE, headless: true, args: set.args });
        const v = await openVisual(b, switched.cookies);
        const ready = await waitScene(v.page, 60000);
        const finalCenter = ready.marks.at(-1)?.center ?? 0;
        const sceneOk = ready.marks.find((m) => m.center > 500) ?? null;
        const full = ready.marks.find((m) => m.center >= Math.max(1, finalCenter) * 0.95) ?? null;
        const st = await shot(v.page, `3d-flags-${set.name}.png`);
        rows.push({
          flags: set.args,
          webgl: await v.page.evaluate(() => {
            const c = document.querySelector("canvas") as HTMLCanvasElement | null;
            const gl = c ? (c.getContext("webgl2") as WebGL2RenderingContext | null) : null;
            return gl ? gl.getParameter(gl.VERSION) : null;
          }),
          ready: {
            scene_ms: sceneOk?.t ?? null,
            full_colors_ms: full?.t ?? null,
            final_center_unique_colors: finalCenter,
          },
          center_unique_colors: st.center_unique_colors,
          unique_colors: st.unique_colors,
          errors: [...new Set(v.errors)].slice(0, 2),
        });
        await v.context.close();
        await b.close();
      }
      results["flags"] = rows;
    }

    // ===== 5. ракурсы: localStorage камеры, select камеры, тур-режим =====
    {
      const switched = await switchSessionObject(session, READ_OBJECT);
      const v = await openVisual(browserDefault, switched.cookies);
      await v.page.waitForTimeout(10000);
      const baseStats = await shot(v.page, "3d-angle-base.png");
      const base = decodePng(readFileSync(baseStats.path));

      // 5a. общий изометр: select #camera_type = CamOrtho
      const selectInfo = await v.page.evaluate(() => {
        const sel = document.querySelector("#camera_type") as HTMLSelectElement | null;
        if (!sel) return { ok: false };
        const options = [...sel.options].map((o) => `${o.value}:${o.text}`);
        sel.value = "CamOrtho";
        sel.dispatchEvent(new Event("change", { bubbles: true }));
        return { ok: true, options, value: sel.value };
      });
      await v.page.waitForTimeout(2500);
      const orthoStats = await shot(v.page, "3d-angle-iso.png");
      const ortho = decodePng(readFileSync(orthoStats.path));

      // 5b. из комнаты: тур-режим
      const tourInfo = await v.page.evaluate(() => {
        const t = document.querySelector("#enter_tour_mode") as HTMLElement | null;
        if (!t) return { ok: false };
        t.click();
        return { ok: true, switch_class: document.querySelector("#tour_mode_switch")?.className };
      });
      await v.page.waitForTimeout(2500);
      const tourStats = await shot(v.page, "3d-angle-room.png");
      const tour = decodePng(readFileSync(tourStats.path));

      // 5c. сверху: камера из localStorage (position над целью)
      const topCtx = await openVisual(browserDefault, switched.cookies);
      await topCtx.context.addInitScript(([obj, plan]) => {
        localStorage.setItem(`RPlanner_savedCamera_${obj}_${plan}`, JSON.stringify({ position: { x: 560, y: 2400, z: 560 }, target: { x: 560, y: 0, z: 560 }, time: Date.now() }));
        localStorage.setItem(`RPlanner_camByMode_${obj}_${plan}`, JSON.stringify({ GENERAL: "MainCamera", time: Date.now() }));
      }, [READ_OBJECT, switched.planId]);
      await topCtx.page.reload({ waitUntil: "domcontentloaded" });
      await topCtx.page.waitForTimeout(10000);
      const topStats = await shot(topCtx.page, "3d-angle-top.png");
      const topImg = decodePng(readFileSync(topStats.path));

      results["angles"] = {
        camera_select: { ...selectInfo, shot: orthoStats, changed_share_vs_base: changedShare(base, ortho) },
        tour_mode: { ...tourInfo, shot: tourStats, changed_share_vs_base: changedShare(base, tour), changed_share_vs_iso: changedShare(ortho, tour) },
        top_from_local_storage: { shot: topStats, changed_share_vs_base: changedShare(base, topImg) },
        storage_keys: ["RPlanner_savedCamera_<object>_<plan>", "RPlanner_camByMode_<object>_<plan>", "RPlanner_walkerSavedCamera_<object>_<plan>"],
        base_shot: baseStats,
      };
      await v.context.close();
      await topCtx.context.close();
    }

    }

    // ===== 6. сохранённое против несохранённого (только --allow-write) =====
    if (ALLOW_WRITE) {
      results["write"] = await writeStage(browserDefault, writeCookies);
    }
  } finally {
    await browserDefault.close().catch(() => {});
  }
}

// ---------- этап записи: 7887657 ----------
type Backup = { save_id: string; data: string; model: Record<string, unknown> };

async function fetchBackup(cookies: SessionCookie[]): Promise<Backup> {
  const r = await loadModel({ cookies, account: true }, WRITE_OBJECT, WRITE_PLAN);
  return { save_id: r.save_id, data: JSON.stringify(r.model), model: r.model as Record<string, unknown> };
}

/** Сверка модели: служебные/транзитные ключи и регенерируемые id не сравниваются. */
function stripModel(model: Record<string, unknown>): string {
  const c = structuredClone(model) as Record<string, unknown>;
  for (const k of ["errors", "logs", "log_plan", "session", "version", "drawing", "params", "final", "signals", "smeta_water_pipes", "save_id", "is_forced"]) delete c[k];
  const stripIds = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(stripIds);
    if (v !== null && typeof v === "object") {
      const o: Record<string, unknown> = {};
      for (const [k, val] of Object.entries(v as Record<string, unknown>)) o[k] = k === "id" && typeof val === "string" ? "<regen>" : stripIds(val);
      return o;
    }
    return v;
  };
  const norm = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(norm);
    if (v !== null && typeof v === "object") {
      const out: Record<string, unknown> = {};
      for (const k of Object.keys(v as Record<string, unknown>).sort()) out[k] = norm((v as Record<string, unknown>)[k]);
      return out;
    }
    return v;
  };
  for (const key of ["rooms1", "rooms2"]) {
    const rooms = c[key] as Record<string, unknown> | undefined;
    if (rooms && typeof rooms === "object") {
      const entries = Object.entries(rooms).map(([rid, r]) => [rid, stripIds(r)] as const)
        .sort((u, v) => JSON.stringify(u[1]).localeCompare(JSON.stringify(v[1])));
      c[key] = Object.fromEntries(entries.map(([, v], i) => [`ROOM${i + 1}`, v]));
    }
  }
  return JSON.stringify(norm(c));
}

async function writeStage(browser: Browser, cookies: SessionCookie[]): Promise<unknown> {
  const log: Record<string, unknown> = {};
  const backup = await fetchBackup(cookies);
  const backupPath = `${TMP_DIR}/backup-3d-probe-${Date.now()}.json`;
  writeFileSync(backupPath, JSON.stringify({ object_id: WRITE_OBJECT, plan_id: WRITE_PLAN, save_id: backup.save_id, model: backup.model }, "", 1));
  log["backup"] = { path: backupPath, save_id: backup.save_id, bytes: backup.data.length };

  const patched = { patchMissingBalconyDoor: true };
  const shotOfCurrent = async (name: string, itemId?: string | null) => {
    const v = await openVisual(browser, cookies, { ...patched, itemId: itemId ?? null });
    await v.page.waitForTimeout(9000);
    const st = await shot(v.page, name);
    const payload = v.payloads.at(-1) ?? null;
    const errs = [...new Set(v.errors)];
    await v.context.close();
    return { shot: st, payload, errors: errs.slice(0, 2), blocked_writes: v.blockedWrites.n };
  };

  // 6.0 эталон до правок и шум двух загрузок
  const before = await shotOfCurrent("3d-7887657-before.png");
  const beforeAgain = await shotOfCurrent("3d-7887657-before-2.png");
  log["baseline"] = before;
  log["noise"] = { changed_share_two_loads: changedShare(decodePng(readFileSync(before.shot.path)), decodePng(readFileSync(beforeAgain.shot.path))) };

  // 6.1 item_add БЕЗ сохранения (правка живёт в рабочем пространстве MCP)
  const entry = toToolEntry(ITEM_NAME, (loadCachedTools(CATALOG_VERSION) ?? {})[ITEM_NAME] ?? {});
  const ws = new Workspace({
    session: { cookies, account: true } satisfies SessionState,
    loadModel,
    openEditor: (s, o, p, opts) => openEditor(s, o, p, BROWSER_TIMEOUT_MS, opts),
  });
  await ws.open(WRITE_OBJECT, WRITE_PLAN);
  const rooms = ws.rooms();
  const room = rooms.reduce((a, b) => (b.areaCm2 > a.areaCm2 ? b : a));
  const cx = room.polygon.reduce((s, p) => s + p.x, 0) / room.polygon.length;
  const cy = room.polygon.reduce((s, p) => s + p.y, 0) / room.polygon.length;
  const item = ws.apply("probe-item-add", (m) => addItem(m, {
    name: ITEM_NAME,
    position: { center: { x: cx * 10, y: cy * 10 } },
    catalogEntry: entry,
  }, ws.rooms()));
  log["item"] = { name: ITEM_NAME, id_masked: item.id.slice(0, 3) + "…", room_area_m2: +(room.areaCm2 / 10000).toFixed(2) };
  const unsaved = await shotOfCurrent("3d-7887657-unsaved.png", item.id);
  log["unsaved"] = unsaved;

  // 6.2 сохранение (штатный путь MCP: редактор + POST save) и снимок
  const save1 = await ws.save();
  log["save_after_add"] = { save_id: save1.save_id, before: save1.save_id_before, verified: save1.verified, backup_path: save1.backup_path };
  const saved = await shotOfCurrent("3d-7887657-saved.png", item.id);
  log["saved"] = saved;

  // 6.3 удаление временного предмета и сохранение
  ws.apply("probe-item-delete", (m) => deleteItem(m, item.id));
  const save2 = await ws.save();
  log["save_after_delete"] = { save_id: save2.save_id, before: save2.save_id_before, verified: save2.verified };
  const after = await shotOfCurrent("3d-7887657-after-delete.png", item.id);
  log["after_delete"] = after;

  // 6.4 сверка модели с копией; при расхождении — точное восстановление копии raw-save
  let now = await fetchBackup(cookies);
  const stripSame = stripModel(now.model) === stripModel(backup.model);
  let exactSame = JSON.stringify(now.model) === JSON.stringify(backup.model);
  log["verify"] = { exact_equal_to_backup: exactSame, strip_equal: stripSame, save_id: now.save_id };
  if (!exactSame) {
    // точное восстановление: пишем исходную raw-модель тем же save-эндпоинтом (is_forced),
    // минуя нормализацию редактора — иначе производные поля (rooms1.*, pipes_gas.*)
    // остаются пересчитанными и «исходное состояние» не восстанавливается.
    const authkey = effectiveCookieValue({ cookies, account: true }, "authkey");
    const res = await saveModel({ cookies, account: true }, {
      objectId: WRITE_OBJECT,
      planId: WRITE_PLAN,
      authkey,
      saveId: now.save_id,
      model: backup.model,
      isForced: true,
    });
    now = await fetchBackup(cookies);
    exactSame = JSON.stringify(now.model) === JSON.stringify(backup.model);
    log["restore"] = { save_ok: res.ok, save_id: res.save_id, exact_equal_to_backup: exactSame };
  }
  const restored = await shotOfCurrent("3d-7887657-restored.png", item.id);
  log["restored"] = restored;
  await ws.close().catch(() => {});

  log["pixel_diff"] = {
    unsaved_vs_before: changedShare(decodePng(readFileSync(before.shot.path)), decodePng(readFileSync(unsaved.shot.path))),
    saved_vs_before: changedShare(decodePng(readFileSync(before.shot.path)), decodePng(readFileSync(saved.shot.path))),
    after_delete_vs_before: changedShare(decodePng(readFileSync(before.shot.path)), decodePng(readFileSync(after.shot.path))),
    restored_vs_before: changedShare(decodePng(readFileSync(before.shot.path)), decodePng(readFileSync(restored.shot.path))),
  };
  return log;
}

try {
  await main();
} catch (e) {
  const err = e as { name?: string; code?: string; message?: string };
  results["error"] = { name: err.name ?? "Error", code: err.code ?? null, message: (err.message ?? "").slice(0, 300) };
  console.error(`проба остановлена: ${err.name ?? "Error"} ${err.code ?? ""} ${(err.message ?? "").slice(0, 200)}`);
  process.exitCode = 1;
}
writeFileSync(`${OUT_DIR}/3d-probe.json`, JSON.stringify(results, null, 1) + "\n");
console.log(JSON.stringify({ ok: process.exitCode !== 1, json: `${OUT_DIR}/3d-probe.json` }));
