import { join } from "node:path";
import { inflateSync } from "node:zlib";
import { errors as playwrightErrors, type BrowserContext, type Page } from "playwright-core";
import { BASE_URL, BROWSER_TIMEOUT_MS, RENDERS_DIR } from "./config.ts";
import { getSharedBrowser } from "./browser.ts";
import { McpError } from "./errors.ts";
import { ensurePrivateDir, writePrivateFile } from "./fs-safe.ts";
import { newContextOptions } from "./editor/adapter.ts";
import { effectiveCookieValue, type SessionState } from "./session.ts";
import { edgeInwardNormal, type RoomPolygon } from "./model/rooms.ts";
import { midpoint, pointInPolygon } from "./model/geometry.ts";
import { parseLoadResponse, type RawLoadResponse } from "./api.ts";
import { globalLimiter } from "./http.ts";
import { assertModelSafeForEditor } from "./model/strings.ts";
import type { Model } from "./model/types.ts";

// T23: render_3d — снимок WebGL-сцены /planner/visual/ в PNG + MCP image-контент.
// Контракт проверен живой пробой .orca-reports/515-3d-probe.md:
//  * проект 3D-страница берёт из cookie сессии (object_id/object_plan_id), query игнорирует;
//  * сцена — `#paint_scene > canvas` (WebGL2), проверяются контрастные границы по всему кадру;
//  * снимок берётся page.screenshot (canvas.toDataURL пуст при preserveDrawingBuffer:false);
//  * ракурсы: iso — select #camera_type = CamOrtho; top — localStorage savedCamera
//    (position над целью); room — MainCamera внутри помещения (приёмка 516);
//  * 3D показывает сохранённое на сервере состояние, несохранённые правки в кадр не попадают.

export type Render3dPreset = "iso" | "top" | "room";

/** Ожидание стабилизации сцены (мс): загрузка моделей/текстур в headless занимает секунды. */
const SCENE_TIMEOUT_MS = 45_000;
const POLL_MS = 500;

export type CameraPoint = { x: number; y: number; z: number };
export type StorageCamera = { position: CameraPoint; target: CameraPoint; time: number };
export type StorageWalker = { roomId: string | null; position: [number, number, number]; target: [number, number, number]; time: number };

export type SceneCamera = {
  /** localStorage RPlanner_savedCamera_<object>_<plan> (null — не задаём). */
  saved: StorageCamera | null;
  /** localStorage RPlanner_camByMode_<object>_<plan>. */
  modes: { GENERAL: "MainCamera" };
};

export type Render3dOptions = {
  objectId: string;
  planId: string;
  saveId: string;
  preset: Render3dPreset;
  /** Комната для preset=room (метка R<n> или id сайта); по умолчанию самая большая. */
  roomRef?: string;
  widthPx: number;
  rooms: RoomPolygon[];
};

export type Rendered3d = {
  png: Buffer;
  widthPx: number;
  heightPx: number;
  preset: Render3dPreset;
  room: string | null;
  uniqueColors: number;
};

/** Область комнат в см: центр и габариты (для камеры «сверху»). */
export function roomsBounds(rooms: RoomPolygon[]): { cx: number; cy: number; minX: number; minY: number; maxX: number; maxY: number } | null {
  if (rooms.length === 0) return null;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const room of rooms) {
    for (const p of room.polygon) {
      if (p.x < minX) minX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.x > maxX) maxX = p.x;
      if (p.y > maxY) maxY = p.y;
    }
  }
  return { cx: (minX + maxX) / 2, cy: (minY + maxY) / 2, minX, minY, maxX, maxY };
}

/** Камера «сверху»: точка над центром комнат, цель — пол под ней (см; ось Y вверх). */
export function topCamera(rooms: RoomPolygon[]): StorageCamera | null {
  const b = roomsBounds(rooms);
  if (!b) return null;
  const height = Math.max(b.maxX - b.minX, b.maxY - b.minY) * 1.8 + 700;
  return {
    position: { x: b.cx, y: height, z: b.cy },
    target: { x: b.cx, y: 0, z: b.cy },
    time: Date.now(),
  };
}

/** Комната preset=room: по метке R<n> (порядок model_get) или id сайта; иначе самая большая. */
export function resolveRoom(rooms: RoomPolygon[], roomRef?: string): { room: RoomPolygon; label: string } {
  if (rooms.length === 0) {
    throw new McpError("GEOMETRY_CONFLICT", "в модели нет замкнутых помещений — вид из комнаты недоступен", {
      details: { kind: "no_rooms" },
    });
  }
  if (roomRef !== undefined && roomRef.trim() !== "") {
    const ref = roomRef.trim();
    const m = /^R(\d+)$/i.exec(ref);
    const byLabel = m ? rooms[Number(m[1]) - 1] : undefined;
    const room = byLabel ?? rooms.find((r) => r.roomId === ref);
    if (!room) {
      throw new McpError("NOT_FOUND", "комната не найдена в сохранённой планировке", {
        hint: "укажите метку R<n> сохранённого плана или id комнаты сайта. При dirty метки model_get могут отличаться",
      });
    }
    const idx = rooms.indexOf(room) + 1;
    return { room, label: `R${idx}` };
  }
  const largest = rooms.reduce((a, b) => (b.areaCm2 > a.areaCm2 ? b : a));
  return { room: largest, label: `R${rooms.indexOf(largest) + 1}` };
}

/** Камера walker: глаз в углу комнаты на 160 см, цель — противоположный угол (см). */
export function roomWalkerCamera(room: RoomPolygon): StorageWalker {
  const xs = room.polygon.map((p) => p.x);
  const ys = room.polygon.map((p) => p.y);
  const minX = Math.min(...xs), maxX = Math.max(...xs);
  const minY = Math.min(...ys), maxY = Math.max(...ys);
  const w = maxX - minX, h = maxY - minY;
  let eye = { x: minX + w * 0.25, y: minY + h * 0.25 };
  let look = { x: minX + w * 0.75, y: minY + h * 0.75 };
  // В Г-образной комнате угол габаритного прямоугольника может лежать за стеной.
  const poly = room.polygon;
  if (!pointInPolygon(poly, eye) || !pointInPolygon(poly, look)) {
    const edge = poly.findIndex((a, i) => {
      const b = poly[(i + 1) % poly.length]!;
      const n = edgeInwardNormal(a, b, poly);
      if (!n) return false;
      const mid = midpoint(a, b);
      eye = { x: mid.x + 30 * n.x, y: mid.y + 30 * n.y };
      look = { x: mid.x + 60 * n.x, y: mid.y + 60 * n.y };
      return pointInPolygon(poly, eye) && pointInPolygon(poly, look);
    });
    if (edge < 0) throw new McpError("GEOMETRY_CONFLICT", "не удалось поставить камеру внутри выбранной комнаты");
  }
  return {
    roomId: room.roomId,
    position: [eye.x, 160, eye.y],
    target: [look.x, 120, look.y],
    time: Date.now(),
  };
}

/** Внутренняя камера комнаты в формате localStorage savedCamera (глаз 160 см, цель 120 см). */
export function roomInteriorCamera(room: RoomPolygon): StorageCamera {
  const walker = roomWalkerCamera(room);
  const [x, y, z] = walker.position;
  const [tx, ty, tz] = walker.target;
  return { position: { x, y, z }, target: { x: tx, y: ty, z: tz }, time: Date.now() };
}

/** Состояние камеры для пресета: localStorage-ключи и режим. */
export function sceneCamera(preset: Render3dPreset, rooms: RoomPolygon[], roomRef?: string): { camera: SceneCamera; room: string | null } {
  if (preset === "top") {
    const saved = topCamera(rooms);
    if (!saved) throw new McpError("GEOMETRY_CONFLICT", "в модели нет помещений — вид сверху не построить");
    return { camera: { saved, modes: { GENERAL: "MainCamera" } }, room: null };
  }
  if (preset === "room") {
    const { room, label } = resolveRoom(rooms, roomRef);
    // вид из комнаты — общая камера внутри помещения (проверено пробой: savedCamera
    // применяется при загрузке). Тур-режим сайта комнату не переключает (клик по карте
    // не меняет walker.roomId), поэтому внутренняя камера строится геометрией.
    return { camera: { saved: roomInteriorCamera(room), modes: { GENERAL: "MainCamera" } }, room: label };
  }
  return { camera: { saved: null, modes: { GENERAL: "MainCamera" } }, room: null };
}

// ---------- PNG без зависимостей: размеры, уникальные цвета ----------
type Img = { w: number; h: number; px: Uint8Array };

/** Минимальный декодер PNG (8 бит/канал, color type 0/2/4/6) — только для подсчёта цветов. */
export function decodePng(buf: Buffer): Img {
  if (buf.length < 8 || buf.readUInt32BE(0) !== 0x89504e47) throw new McpError("INTERNAL", "снимок холста не является PNG");
  let off = 8;
  let w = 0, h = 0, bitDepth = 0, colorType = 0;
  const idat: Buffer[] = [];
  while (off + 8 <= buf.length) {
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
  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 0 ? 1 : colorType === 4 ? 2 : -1;
  if (bitDepth !== 8 || bpp < 0) {
    throw new McpError("INTERNAL", `снимок холста: неподдерживаемый PNG (bitDepth ${bitDepth}, colorType ${colorType})`);
  }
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
        default: throw new McpError("INTERNAL", `снимок холста: неизвестный PNG-фильтр ${filter}`);
      }
      cur[x] = r & 0xff;
    }
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      if (bpp >= 3) { out[i] = cur[x * bpp]!; out[i + 1] = cur[x * bpp + 1]!; out[i + 2] = cur[x * bpp + 2]!; }
      else { out[i] = out[i + 1] = out[i + 2] = cur[x * bpp]!; }
      out[i + 3] = bpp === 4 ? cur[x * bpp + 3]! : 255;
    }
    prev.set(cur);
  }
  return { w, h, px: out };
}

/** Число уникальных RGB-цветов снимка (диагностика). */
export function uniqueColors(img: Img): number {
  const set = new Set<number>();
  for (let i = 0; i < img.px.length; i += 4) set.add((img.px[i]! << 16) | (img.px[i + 1]! << 8) | img.px[i + 2]!);
  return set.size;
}

// Исключаем рамку и подавляем тонкие штрихи медианой по строкам,
// затем по столбцам. Так и на пересечениях сетки штрихи толщиной
// до 3 px из 7 не меняют цвет фона. Нужен контраст самих поверхностей.
function hasSurfaceContrast({ w, h, px }: Img): boolean {
  const row = new Uint8Array(7), column = new Uint8Array(7);
  const min = [255, 255, 255], max = [0, 0, 0];
  for (let y = 4; y + 7 <= h - 4; y += 7) {
    for (let x = 4; x + 7 <= w - 4; x += 7) {
      for (let c = 0; c < 3; c++) {
        for (let j = 0; j < 7; j++) {
          const start = ((y + j) * w + x) * 4 + c;
          for (let i = 0; i < 7; i++) row[i] = px[start + 4 * i]!;
          column[j] = row.sort()[3]!;
        }
        const median = column.sort()[3]!;
        min[c] = Math.min(min[c]!, median);
        max[c] = Math.max(max[c]!, median);
        if (max[c]! - min[c]! >= 16) return true;
      }
    }
  }
  return false;
}

/** На PNG 516/517 без панелей минимум 14 из 64 ячеек и 1,16% пикселей
 * с перепадом >=16. Оставляем запас для простых сцен. Шум 240–255 не
 * достигает перепада, пятно 7,5% × 7,5% затронет максимум четыре ячейки. */
export function isBlankScene(img: Img): boolean {
  const { w, h, px } = img;
  const tiles = new Uint32Array(64);
  let edges = 0;
  for (let y = 1; y < h; y++) {
    for (let x = 1; x < w; x++) {
      const i = (y * w + x) * 4;
      for (let c = i; c < i + 3; c++) {
        if (Math.abs(px[c]! - px[c - 4]!) < 16 && Math.abs(px[c]! - px[c - 4 * w]!) < 16) continue;
        tiles[Math.floor(x * 8 / w) + 8 * Math.floor(y * 8 / h)]!++;
        edges++;
        break;
      }
    }
  }
  // Одиночная точка даёт до трёх перепадов (сама, справа, снизу).
  // Узкая полоса может пересечь границу ячеек и занять два ряда или столбца.
  const rows = new Set<number>(), columns = new Set<number>();
  let active = 0;
  tiles.forEach((count, i) => {
    if (count < 4) return;
    active++;
    rows.add(Math.floor(i / 8));
    columns.add(i % 8);
  });
  return active < 6 || rows.size < 3 || columns.size < 3 || edges < w * h * 0.001 || !hasSurfaceContrast(img);
}

function sameFrame(a: Img, b: Img): boolean {
  return a.w === b.w && a.h === b.h && Buffer.compare(a.px, b.px) === 0;
}

type PageRig = { context: BrowserContext; page: Page; failure?: McpError; loaded: boolean };

/** Временная страница читает модель POST-запросом. Сохранения и прочие POST запрещены. */
export function visualRequest(method: string, url: string): "read" | "model" | "block" {
  const u = new URL(url);
  if (u.origin === BASE_URL && u.pathname === "/setup/api/visual/" && method === "POST") return "model";
  if (method !== "GET" && method !== "HEAD") return "block";
  if (u.pathname.startsWith("/setup/") || u.pathname.startsWith("/client/")) return "block";
  return "read";
}

function mismatchError(): McpError {
  return new McpError("EDITOR_PROJECT_MISMATCH", "3D-страница открыла другой проект или планировку", {
    hint: "проверьте текущий проект и план сессии. Перед повторным project_open учтите несохранённые правки",
  });
}

/** Сверка ответа до передачи модели странице. В visual верхний object_id может отсутствовать. */
export function checkVisualModel(raw: RawLoadResponse, objectId: string, planId: string, saveId: string): void {
  const loaded = parseLoadResponse(raw);
  if (loaded.plan_id !== planId || (loaded.object_id && loaded.object_id !== objectId)) throw mismatchError();
  for (const [actual, expected] of [[loaded.model.id, objectId], [loaded.model.plan_id, planId]]) {
    if (actual && String(actual) !== "0" && String(actual) !== expected) throw mismatchError();
  }
  if (!saveId || loaded.save_id !== saveId) {
    throw new McpError("RENDER_OUT_OF_SYNC", "ревизия сцены 3D не совпадает с сохранённой планировкой", {
      hint: "проверьте несохранённые правки перед повторным project_open",
    });
  }
  assertModelSafeForEditor(loaded.model as Model);
}

// Временная копия только для уже выбранного объекта. Не переключаем авторизацию
// подменой object_id. DOM и ответ visual должны независимо подтвердить пару.
function visualSession(session: SessionState, opts: Render3dOptions): SessionState {
  if (effectiveCookieValue(session, "object_id") !== opts.objectId) return session;
  const cookies = session.cookies.filter(c => c.name !== "object_plan_id");
  cookies.push({ name: "object_plan_id", value: opts.planId, domain: "remplanner.ru", path: "/", expires: -1 });
  return { ...session, cookies };
}

type DrawCamera = { ortho: boolean; matrix: number[]; version: number };
type VisualWindow = Window & {
  __THREE_DEVTOOLS__?: EventTarget;
  __drawCamera?: DrawCamera & { canvas: HTMLCanvasElement; width: number; height: number };
};

/** Выполняется в браузере до загрузки бандла. Все значения передаются аргументом. */
export function initCamera({ objectId, planId, camera }: Pick<Render3dOptions, "objectId" | "planId"> & { camera: SceneCamera }): void {
  if (location.origin !== "https://remplanner.ru" || window !== window.top) return;
  // Three.js r157 сообщает о создании WebGLRenderer через observe. Снимаем
  // matrixWorld после реального render, независимо от localStorage и select.
  const win = window as VisualWindow;
  const fullScreen = (gl: WebGLRenderingContext, canvas: HTMLCanvasElement) => {
    const full = (rect: Int32Array | null) => rect?.[0] === 0 && rect[1] === 0 && rect[2] === canvas.width && rect[3] === canvas.height;
    return full(gl.getParameter(gl.VIEWPORT)) && (!gl.isEnabled(gl.SCISSOR_TEST) || full(gl.getParameter(gl.SCISSOR_BOX)));
  };
  const events = win.__THREE_DEVTOOLS__ ??= new EventTarget();
  events.addEventListener("observe", (event) => {
    type Camera = { isOrthographicCamera?: boolean; matrixWorld: { elements: number[] } };
    const renderer = (event as CustomEvent).detail;
    if (!renderer?.isWebGLRenderer) return;
    const render = renderer.render;
    renderer.render = function (scene: { isScene?: boolean }, camera: Camera) {
      // Один renderer обслуживает и холст, и промежуточные WebGLRenderTarget.
      const canvas = renderer.domElement;
      const screen = renderer.getRenderTarget?.() === null && canvas === document.querySelector("#paint_scene > canvas");
      const complete = screen && scene?.isScene === true && fullScreen(renderer.getContext(), canvas);
      const result = render.apply(this, arguments);
      if (screen) {
        const { width, height } = canvas;
        const prev = win.__drawCamera;
        // Вставка и финальный quad не подтверждают ни свою камеру, ни прежний полный кадр.
        const valid = complete && renderer.getRenderTarget() === null && fullScreen(renderer.getContext(), canvas);
        const ortho = valid && !!camera.isOrthographicCamera;
        const matrix: number[] = valid ? camera.matrixWorld.elements : [];
        // Смена холста или позы и возврат между двумя evaluate тоже разрывают пару.
        if (!prev || prev.canvas !== canvas || prev.width !== width || prev.height !== height ||
          !valid || prev.ortho !== ortho || matrix.some((v, i) => v !== prev.matrix[i])) {
          win.__drawCamera = { canvas, width, height, ortho, matrix: matrix.slice(), version: (prev?.version ?? 0) + 1 };
        }
      }
      return result;
    };
  });
  const suffix = `_${objectId}_${planId}`;
  if (camera.saved) localStorage.setItem("RPlanner_savedCamera" + suffix, JSON.stringify(camera.saved));
  localStorage.setItem("RPlanner_camByMode" + suffix, JSON.stringify({ ...camera.modes, time: Date.now() }));
}

async function open3dPage(session: SessionState, opts: Render3dOptions, camera: SceneCamera,
  onContext: (context: BrowserContext) => void): Promise<PageRig> {
  const browser = await getSharedBrowser();
  const height = Math.max(600, Math.round(opts.widthPx * 0.625));
  const context = await browser.newContext({ ...newContextOptions(), viewport: { width: opts.widthPx, height } });
  onContext(context);
  try {
    const cookies = session.cookies.filter((c) => c.domain.replace(/^\./, "") === "remplanner.ru" &&
      (c.expires === -1 || c.expires > Date.now() / 1000));
    if (cookies.length > 0) await context.addCookies(cookies);
    const page = await context.newPage();
    const rig: PageRig = { context, page, loaded: false };
    await context.route("**/*", async (route) => {
      const req = route.request();
      const action = visualRequest(req.method(), req.url());
      if (action === "block") return route.abort().catch(() => {});
      if (action === "read") return route.continue().catch(() => {});
      try {
        if (new URL(req.url()).searchParams.get("object_id") !== opts.objectId) throw mismatchError();
        await globalLimiter.acquire();
        const response = await route.fetch({ maxRedirects: 0, timeout: BROWSER_TIMEOUT_MS });
        if (!response.ok()) throw new McpError("SITE_ERROR", "не удалось загрузить модель 3D");
        checkVisualModel(await response.json(), opts.objectId, opts.planId, opts.saveId);
        await route.fulfill({ response });
        rig.loaded = true;
      } catch (e) {
        rig.failure = e instanceof playwrightErrors.TimeoutError ? emptySceneError(0)
          : e instanceof McpError ? e : new McpError("SITE_ERROR", "не удалось проверить модель 3D");
        await route.abort().catch(() => {});
      }
    });
    await context.addInitScript(initCamera, { objectId: opts.objectId, planId: opts.planId, camera });
    page.on("pageerror", (e) => {
      if (/balconyDoor|reading 'type'|reading 'Context'/i.test(e.message)) rig.failure ??= engineCrashError();
    });
    await globalLimiter.acquire();
    await page.goto(`${BASE_URL}/planner/visual/`, { waitUntil: "domcontentloaded", timeout: BROWSER_TIMEOUT_MS });
    const attrs = await page.evaluate(() => ({
      objectId: document.body.getAttribute("data-object-id"),
      planId: document.body.getAttribute("data-plan_id"),
    }));
    if (attrs.objectId === null || attrs.objectId === "") {
      throw new McpError("SESSION_EXPIRED", "3D-страница открылась без проекта (нет active-сессии или cookie объекта)", {
        hint: "выполните project_open нужного проекта (и npm run login при истёкшей сессии)",
      });
    }
    if (attrs.objectId !== opts.objectId || attrs.planId !== opts.planId) throw mismatchError();
    return rig;
  } catch (e) {
    if (e instanceof playwrightErrors.TimeoutError) throw emptySceneError(0);
    if (e instanceof McpError) throw e;
    throw new McpError("SITE_ERROR", "не удалось открыть страницу 3D");
  }
}

async function canvasBox(page: Page) {
  return page.evaluate(() => {
    const c = document.querySelector<HTMLCanvasElement>("#paint_scene > canvas");
    if (!c) return null;
    const r = c.getBoundingClientRect();
    if (r.width < 10 || r.height < 10) return null;
    const box = { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) };
    const draw = (window as VisualWindow).__drawCamera;
    const camera = draw && draw.canvas === c && draw.width === c.width && draw.height === c.height
      ? { ortho: draw.ortho, matrix: draw.matrix, version: draw.version } : null;
    const gl = camera && c.getContext("webgl2");
    return { box, camera, webgl: !!gl && !gl.isContextLost() };
  });
}

/** У evaluate нет собственного timeout. Дедлайн общий для открытия, камеры и снимков. */
async function within<T>(deadline: number, pending: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(emptySceneError(0)), Math.max(0, deadline - Date.now()));
    });
    const result = await Promise.race([pending, timeout]);
    if (Date.now() >= deadline) throw emptySceneError(0);
    return result;
  } finally {
    clearTimeout(timer);
  }
}

/** Два одинаковых снимка одной позы. До переключения iso ждём исходную MainCamera. */
export async function waitStableScene(rig: PageRig, deadline: number,
  expected: StorageCamera | "initial" | null = "initial", room?: RoomPolygon) {
  const { page } = rig;
  let previous: { img: Img; version: number } | undefined;
  let colors = 0;
  let mismatch = false;
  const cameraError = () => new McpError("EDITOR_INCOMPATIBLE", "3D-страница не подтвердила выбранный ракурс или комнату", {
    hint: "повторите снимок и проверьте выбранный вид в 3D-редакторе",
  });
  while (Date.now() < deadline) {
    if (rig.failure) throw rig.failure;
    if (mismatch && Date.now() + POLL_MS >= deadline) throw cameraError();
    await within(deadline, page.waitForTimeout(POLL_MS));
    if (!rig.loaded) continue;
    const snapshot = await within(deadline, canvasBox(page));
    if (!snapshot) { previous = undefined; continue; }
    const { box, camera: before } = snapshot;
    if (!before || !cameraMatches(before, expected, room)) {
      previous = undefined;
      mismatch = true;
      continue;
    }
    const png = await within(deadline, page.screenshot({
      clip: box, animations: "disabled", timeout: Math.max(1, deadline - Date.now()),
      // Панели и индикатор загрузки не должны давать цвета пустому WebGL-холсту.
      style: "body * { visibility: hidden !important } #paint_scene > canvas { visibility: visible !important }",
    }));
    const after = await within(deadline, canvasBox(page));
    if (rig.failure) throw rig.failure;
    if (!after?.camera || before.version !== after.camera.version || !cameraMatches(after.camera, expected, room) ||
      box.x !== after.box.x || box.y !== after.box.y || box.width !== after.box.width || box.height !== after.box.height) {
      previous = undefined;
      mismatch = true;
      continue;
    }
    mismatch = false;
    const img = decodePng(png);
    colors = uniqueColors(img);
    if (previous?.version === after.camera.version && sameFrame(previous.img, img) && !isBlankScene(img)) {
      if (!after.webgl || Date.now() >= deadline) throw emptySceneError(colors);
      return { png, img, width: img.w, height: img.h, colors };
    }
    previous = { img, version: after.camera.version };
  }
  throw rig.failure ?? (mismatch ? cameraError() : emptySceneError(colors));
}

function engineCrashError(): McpError {
  return new McpError("RENDER_3D_EMPTY", "движок 3D упал при загрузке сцены", {
    hint: "проверьте балконные двери в сохранённой модели. Известная причина — проём window_door без объекта balconyDoor",
    details: { reason: "engine_crash" },
  });
}

function emptySceneError(colors: number): McpError {
  return new McpError("RENDER_3D_EMPTY", "холст пуст или WebGL не успел отрисовать стабильную сцену", {
    hint: "проверьте WebGL2 в Chrome и наличие помещений в сохранённом проекте. Возможная причина — window_door без balconyDoor",
    details: { unique_colors: colors },
  });
}

function sanitize(name: string): string {
  return name.replace(/[^a-zA-Z0-9_-]+/g, "_").slice(0, 40) || "object";
}

/** В matrixWorld Three.js глаз в столбце 4, направление взгляда — минус ось Z. */
function cameraMatches(actual: DrawCamera, expected: StorageCamera | "initial" | null, room?: RoomPolygon): boolean {
  const m = actual.matrix;
  if (!m || m.length !== 16 || !m.every(Number.isFinite)) return false;
  if (expected === "initial") return !actual.ortho;
  if (!expected) {
    if (!actual.ortho) return false;
    const x = Math.abs(m[8]!), z = Math.abs(m[10]!);
    const elevation = Math.atan2(m[9]!, Math.hypot(x, z)) * 180 / Math.PI;
    const azimuth = Math.atan2(Math.min(x, z), Math.max(x, z)) * 180 / Math.PI;
    // Ортопроекция CamOrtho на кадре 523 (наклон ≈22°, азимут ≈11° от
    // ближайшей оси) или классическая изометрия. Допуск по обеим осям 5°.
    return (Math.abs(elevation - 22) <= 5 && Math.abs(azimuth - 11) <= 5) ||
      (Math.abs(elevation - 35.264) <= 5 && Math.abs(azimuth - 45) <= 5);
  }
  const { position: p, target: t } = expected;
  if (actual.ortho || Math.hypot(m[12]! - p.x, m[13]! - p.y, m[14]! - p.z) > 5) return false;
  if (room && !pointInPolygon(room.polygon, { x: m[12]!, y: m[14]! })) return false;
  const dx = p.x - t.x, dy = p.y - t.y, dz = p.z - t.z;
  const dot = dx * m[8]! + dy * m[9]! + dz * m[10]!;
  const lengths = Math.hypot(dx, dy, dz) * Math.hypot(m[8]!, m[9]!, m[10]!);
  return lengths > 0 && dot / lengths >= Math.cos(Math.PI / 180); // допуск направления 1°
}

/** Снимок сохранённой 3D-сцены в PNG. Запись visual API страницы блокируется. */
export async function capture3d(session: SessionState, opts: Render3dOptions, openPage = open3dPage,
  timeoutMs = SCENE_TIMEOUT_MS): Promise<Rendered3d> {
  const { camera, room } = sceneCamera(opts.preset, opts.rooms, opts.roomRef);
  const deadline = Date.now() + timeoutMs;
  let context: BrowserContext | undefined;
  try {
    const rig = await within(deadline, openPage(visualSession(session, opts), opts, camera, (created) => {
      // newContext мог завершиться уже после истечения общего дедлайна.
      if (Date.now() >= deadline) {
        void created.close().catch(() => {});
        throw emptySceneError(0);
      }
      context = created;
    }));
    context = rig.context;
    const { page } = rig;
    const polygon = room ? resolveRoom(opts.rooms, room).room : undefined;
    let shot = await waitStableScene(rig, deadline, camera.saved ?? "initial", polygon);
    if (opts.preset === "iso") {
      const switched = await within(deadline, page.evaluate(() => {
        const sel = document.querySelector<HTMLSelectElement>("#camera_type");
        if (!sel) return false;
        sel.value = "CamOrtho";
        sel.dispatchEvent(new Event("change", { bubbles: true }));
        return true;
      }));
      if (!switched) throw new McpError("EDITOR_INCOMPATIBLE", "на странице 3D недоступен переключатель камеры");
      const initial = shot;
      shot = await waitStableScene(rig, deadline, null);
      if (sameFrame(initial.img, shot.img)) throw new McpError("EDITOR_INCOMPATIBLE", "переключение камеры не изменило кадр");
    }
    if (rig.failure) throw rig.failure;
    const { png, width, height, colors } = shot;
    if (width !== opts.widthPx) throw new McpError("EDITOR_INCOMPATIBLE", "ширина холста 3D не совпадает с запрошенной шириной PNG");
    return { png, widthPx: width, heightPx: height, preset: opts.preset, room, uniqueColors: colors };
  } catch (e) {
    if (e instanceof playwrightErrors.TimeoutError) throw emptySceneError(0);
    if (e instanceof McpError) throw e;
    throw new McpError("SITE_ERROR", "не удалось получить снимок 3D");
  } finally {
    if (context) await within(deadline, context.close()).catch(() => {});
  }
}

/** Только после проверки поколения рабочей копии и дублей PNG в render_3d. */
export function publish3d(objectId: string, shot: Rendered3d): string {
  ensurePrivateDir(RENDERS_DIR);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const path = join(RENDERS_DIR, `${sanitize(objectId)}-3d-${shot.preset}-${stamp}.png`);
  writePrivateFile(path, shot.png);
  return path;
}
