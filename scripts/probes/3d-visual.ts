// Живая проба 3D-страницы remplanner (/planner/visual/) — разведка для будущего
// инструмента render_3d. Только чтение.
//
// Что проверяет:
//  1) URL 3D-вида и откуда страница берёт object_id/plan_id (cookie, не query);
//  2) элемент сцены (canvas, размеры, WebGL-контекст) и время готовности к снимку;
//  3) способы снимка (page.screenshot / canvas.toDataURL / visualGetRenderAsBlob)
//     и набор флагов headless Chrome, при которых WebGL-сцена вообще рисуется;
//  4) управление ракурсом из JS (localStorage камеры, select камеры, тур-режим);
//
// Запуск: node scripts/probes/3d-visual.ts
//
// Сессия аккаунта берётся из ~/.remplanner-mcp/state.json (без повторного входа).
// Снимки и JSON-сводка: .orca-reports/3d-*.png, .orca-reports/3d-probe.json.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { inflateSync } from "node:zlib";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import { BASE_URL, BROWSER_TIMEOUT_MS, STATE_PATH } from "../../src/config.ts";
import { loadSession, type SessionCookie } from "../../src/session.ts";
import { switchSessionObject } from "../../src/api.ts";
import { chromeCandidates } from "../../src/browser.ts";
import { maskSecrets } from "../../src/errors.ts";
import { visualRequest } from "../../src/render3d.ts";

// Старые флаги записи отклоняются до доступа к сессии.
if (process.argv.length > 2) {
  console.error("INVALID_ARGUMENT. Проба работает только на чтение и не принимает аргументы. Запустите без флагов.");
  process.exit(1);
}
const URL_OBJECT = "7887657";
const URL_PLAN = "1001798";
const READ_OBJECT = "7937088"; // эталонный проект только для чтения (без записи)
const OUT_DIR = ".orca-reports";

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
function cookieArgs(cookies: SessionCookie[]) {
  return cookies
    .filter((c) => c.domain.endsWith("remplanner.ru"))
    .map((c) => ({ name: c.name, value: c.value, domain: c.domain, path: c.path || "/" }));
}

function numericId(value: unknown): string | null {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return String(value);
  return typeof value === "string" && /^\d+$/.test(value) ? value : null;
}

type VisualPage = {
  context: BrowserContext;
  page: Page;
  errors: { code: string; hint: string }[];
  blockedWrites: { n: number };
  payloads: { save_id: string | null; plan_id: number | null; bytes: number }[];
  counts: string[];
};

/**
 * Страница /planner/visual/ в отдельном контексте с cookies сессии.
 * Разрешён только запрос загрузки модели, как в render_3d.
 */
async function openVisual(browser: Browser, cookies: SessionCookie[]): Promise<VisualPage> {
  const context = await browser.newContext({ viewport: { width: 1600, height: 1000 }, locale: "ru-RU", serviceWorkers: "block" });
  await context.addCookies(cookieArgs(cookies));
  const errors: VisualPage["errors"] = [];
  const blockedWrites = { n: 0 };
  const payloads: VisualPage["payloads"] = [];
  const counts: string[] = [];

  await context.route("**/*", async (route) => {
    try {
      const req = route.request();
      const action = visualRequest(req.method(), req.url());
      if (action === "block") { blockedWrites.n++; await route.abort(); return; }
      if (action === "read") { await route.continue(); return; }
      const resp = await route.fetch({ maxRedirects: 0, timeout: BROWSER_TIMEOUT_MS });
      const body = await resp.text();
      const j = JSON.parse(body) as { save_id?: unknown; plan_id?: unknown };
      await route.fulfill({ response: resp });
      payloads.push({
        save_id: numericId(j.save_id),
        plan_id: typeof j.plan_id === "number" && Number.isSafeInteger(j.plan_id) && j.plan_id >= 0 ? j.plan_id : null,
        bytes: body.length,
      });
    } catch {
      // Playwright вызывает route вне main. В ошибке могут быть URL и заголовки запроса.
      errors.push({ code: "ROUTE_FAILED", hint: "Проверьте доступность страницы 3D и загрузку модели." });
      try { await route.abort(); } catch { /* контекст мог закрыться */ }
    }
  });

  const page = await context.newPage();
  page.on("pageerror", () => {
    if (!errors.length) errors.push({ code: "PAGE_ERROR", hint: "Проверьте загрузку сцены на /planner/visual/." });
  });
  page.on("console", (m) => {
    const t = maskSecrets(m.text()).replace(/%c/g, "");
    const count = t.match(/(?:Комнаты:|Предметы интерьера:|Общее число моделей:|RPlanner3D v)\s*\d+(?:\.\d+)*/);
    if (count) counts.push(count[0].slice(0, 80));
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
  // В шапке страницы видны данные аккаунта. Сохраняем только сцену.
  const buf = await page.screenshot({
    animations: "disabled",
    style: "body * { visibility: hidden !important } #paint_scene > canvas { visibility: visible !important }",
  });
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
const results: Record<string, unknown> = { generated_at: new Date().toISOString(), artifacts: [] };

function keepShot(path: string): ReturnType<typeof shotStats> {
  const st = shotStats(path);
  (results["artifacts"] as unknown[]).push(st);
  return st;
}

async function main(): Promise<void> {
  mkdirSync(OUT_DIR, { recursive: true });
  const EXE = chromeCandidates()[0];
  if (!EXE) throw new Error("Chrome не найден");
  const session = loadSession(STATE_PATH);
  const switchedUrl = await switchSessionObject(session, URL_OBJECT);
  const urlCookies = switchedUrl.cookies;
  const browserDefault = await chromium.launch({ executablePath: EXE, headless: true });
  try {
    // ===== 1. URL и источник object_id/plan_id =====
    {
      const v = await openVisual(browserDefault, urlCookies);
      // заведомо чужие query-параметры: если страница их слушает, object_id поменяется
      await v.page.goto(`${BASE_URL}/planner/visual/?object_id=7929344&plan_id=1084869`, { waitUntil: "domcontentloaded", timeout: BROWSER_TIMEOUT_MS * 2 });
      await v.page.waitForTimeout(2500);
      const attrs = await v.page.evaluate(() => ({
        object_id: document.body.getAttribute("data-object-id"),
        plan_id: document.body.getAttribute("data-plan_id"),
        has_canvas: !!document.querySelector("canvas"),
      }));
      const payload = v.payloads.at(-1) ?? null;
      // ссылка на 3D-режим на странице редактора (только чтение HTML)
      const { fetchPlannerPage } = await import("../../src/api.ts");
      const plannerHtml = await fetchPlannerPage({ cookies: urlCookies, account: true }, URL_OBJECT, URL_PLAN);
      const hasVisualLink = /href="[^"]*\/planner\/visual\/"/.test(plannerHtml);
      results["url"] = {
        page_path: "/planner/visual/",
        query_ignored: attrs.object_id === URL_OBJECT,
        from_cookie: { object_id: numericId(attrs.object_id), plan_id: numericId(attrs.plan_id) },
        visual_api: payload ? { save_id: payload.save_id, plan_id: payload.plan_id, bytes: payload.bytes } : null,
        canvas_present: attrs.has_canvas,
        link_on_planner_page: hasVisualLink,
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
          has_id: !!c.id,
          class_count: c.classList.length,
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
        three_revision: numericId(element.three_revision),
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
          if (!blob) return { present: true, ok: false, code: "NO_BLOB", hint: "Проверьте готовность холста 3D." };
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
          return { present: true, ok: true, size: blob.size, type: ["image/jpeg", "image/png"].includes(blob.type) ? blob.type : null, width: bmp.width, height: bmp.height, dataUrl };
        } catch {
          return { present: true, ok: false, code: "BLOB_ERROR", hint: "Проверьте экспорт снимка в браузере." };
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
            return !!gl;
          }),
          ready: {
            scene_ms: sceneOk?.t ?? null,
            full_colors_ms: full?.t ?? null,
            final_center_unique_colors: finalCenter,
          },
          center_unique_colors: st.center_unique_colors,
          unique_colors: st.unique_colors,
          errors: v.errors,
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
        const option_count = sel.options.length;
        sel.value = "CamOrtho";
        sel.dispatchEvent(new Event("change", { bubbles: true }));
        return { ok: sel.value === "CamOrtho", option_count };
      });
      await v.page.waitForTimeout(2500);
      const orthoStats = await shot(v.page, "3d-angle-iso.png");
      const ortho = decodePng(readFileSync(orthoStats.path));

      // 5b. из комнаты: тур-режим
      const tourInfo = await v.page.evaluate(() => {
        const t = document.querySelector("#enter_tour_mode") as HTMLElement | null;
        if (!t) return { ok: false };
        t.click();
        return { ok: true, has_switch: !!document.querySelector("#tour_mode_switch") };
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

  } finally {
    await browserDefault.close().catch(() => {});
  }
}

try {
  await main();
} catch {
  const error = { code: "PROBE_FAILED", hint: "Проверьте Chrome, сессию и доступ к /planner/visual/." };
  results["error"] = error;
  console.error(`${error.code}. ${error.hint}`);
  process.exitCode = 1;
}
try {
  writeFileSync(`${OUT_DIR}/3d-probe.json`, JSON.stringify(results, null, 1) + "\n");
  console.log(JSON.stringify({ ok: process.exitCode !== 1, json: `${OUT_DIR}/3d-probe.json` }));
} catch {
  console.error("REPORT_WRITE_FAILED. Проверьте права на каталог .orca-reports.");
  process.exitCode = 1;
}
