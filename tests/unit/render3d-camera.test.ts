// T23: чистая часть render_3d — камеры пресетов, разрешение комнаты, признак пустого кадра,
// PNG-декодер для подсчёта уникальных цветов. Живой Chrome не нужен.
import test from "node:test";
import assert from "node:assert/strict";
import { stripTypeScriptTypes } from "node:module";
import { maskSecrets, McpError } from "../../src/errors.ts";
import { runInNewContext } from "node:vm";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { errors as playwrightErrors, type BrowserContext, type Page } from "playwright-core";
import { deflateSync, inflateSync } from "node:zlib";
import {
  type StorageCamera,
  decodePng,
  isBlankScene,
  initCamera,
  checkVisualModel,
  visualRequest,
  capture3d,
  waitStableScene,
  resolveRoom,
  roomWalkerCamera,
  roomsBounds,
  sceneCamera,
  topCamera,
  uniqueColors,
} from "../../src/render3d.ts";
import { RENDERS_DIR } from "../../src/config.ts";
import { ServerContext } from "../../src/server/context.ts";
import { planTools } from "../../src/server/tools-plan.ts";
import { pointInPolygon } from "../../src/model/geometry.ts";
import type { RoomPolygon } from "../../src/model/rooms.ts";

function rect(roomId: string, x1: number, y1: number, x2: number, y2: number, areaCm2 = (x2 - x1) * (y2 - y1)): RoomPolygon {
  return {
    roomId,
    polygon: [
      { x: x1, y: y1 },
      { x: x2, y: y1 },
      { x: x2, y: y2 },
      { x: x1, y: y2 },
    ],
    areaCm2,
    axisAreaCm2: null,
  };
}

const ROOMS = [rect("_r1", 0, 0, 400, 300), rect("_r2", 400, 0, 700, 300)];

test("render_3d: габариты и камера сверху над центром комнат", () => {
  const b = roomsBounds(ROOMS)!;
  assert.equal(b.cx, 350);
  assert.equal(b.cy, 150);
  const cam = topCamera(ROOMS)!;
  assert.equal(cam.target.x, 350);
  assert.equal(cam.target.y, 0);
  assert.equal(cam.target.z, 150);
  assert.equal(cam.position.x, 350);
  assert.equal(cam.position.z, 150);
  // высота зависит от габаритов плана и всегда над сценой
  assert.ok(cam.position.y > 700, `высота ${cam.position.y}`);
});

test("render_3d: камера сверху без комнат — явная ошибка", () => {
  assert.equal(roomsBounds([]), null);
  assert.equal(topCamera([]), null);
  assert.throws(() => sceneCamera("top", []), /нет помещений/);
});

test("render_3d: комната по метке R<n>, id сайта и «самая большая»", () => {
  assert.equal(resolveRoom(ROOMS, "R1").room.roomId, "_r1");
  assert.equal(resolveRoom(ROOMS, "r2").room.roomId, "_r2");
  assert.equal(resolveRoom(ROOMS, "_r2").label, "R2");
  assert.equal(resolveRoom(ROOMS).room.roomId, "_r1"); // площадь больше
  assert.throws(() => resolveRoom(ROOMS, "R9"), /не найдена/);
  assert.throws(() => resolveRoom([], "R1"), /нет замкнутых помещений/);
});

test("render_3d: walker-камера внутри комнаты и смотрит в её глубину", () => {
  const room = ROOMS[0]!;
  const walker = roomWalkerCamera(room);
  assert.equal(walker.roomId, "_r1");
  const [ex, ey, ez] = walker.position;
  const [tx, ty, tz] = walker.target;
  assert.ok(ex > 0 && ex < 400, `eye.x ${ex}`);
  assert.ok(ez > 0 && ez < 300, `eye.z ${ez}`);
  assert.equal(ey, 160);
  assert.equal(ty, 120);
  assert.ok(tx > ex && tz > ez, "цель дальше глаза по обеим осям");
});

test("render_3d: камера не попадает за пределы Г-образной комнаты", () => {
  const room = rect("_r1", 0, 0, 400, 400);
  room.polygon = [{ x: 300, y: 0 }, { x: 400, y: 0 }, { x: 400, y: 400 },
    { x: 0, y: 400 }, { x: 0, y: 300 }, { x: 300, y: 300 }];
  const [x, , y] = roomWalkerCamera(room).position;
  assert.ok(pointInPolygon(room.polygon, { x, y }));
});

test("render_3d: состояние камеры пресета — какие ключи localStorage пишутся", () => {
  const iso = sceneCamera("iso", ROOMS);
  assert.equal(iso.camera.saved, null);
  assert.ok(!("walker" in iso.camera));
  assert.deepEqual(iso.camera.modes, { GENERAL: "MainCamera" });

  const top = sceneCamera("top", ROOMS);
  assert.ok(top.camera.saved !== null);
  assert.equal(top.camera.modes.GENERAL, "MainCamera");

  const room = sceneCamera("room", ROOMS, "R2");
  assert.equal(room.room, "R2");
  // вид из комнаты — общая камера внутри помещения (savedCamera), тур-режим не используется
  assert.ok(!("walker" in room.camera));
  assert.ok(room.camera.saved !== null);
  const [rx, ry, rz] = [room.camera.saved!.position.x, room.camera.saved!.position.y, room.camera.saved!.position.z];
  assert.ok(rx > 400 && rx < 700 && rz > 0 && rz < 300, `камера внутри комнаты R2: ${rx},${ry},${rz}`);
  assert.equal(ry, 160);
  assert.deepEqual(room.camera.modes, { GENERAL: "MainCamera" });
});

test("render_3d: однотонный кадр и единичные точки без протяжённых границ пусты", () => {
  assert.equal(isBlankScene(decodePng(pattern(() => [255, 255, 255]))), true);
  assert.equal(isBlankScene(decodePng(pattern((x, y) => x % 40 === 2 && y === 1 ? [0, 0, 0] : [255, 255, 255]))), true);
});

// ---------- PNG-декодер: собираем маленький PNG из zlib (без зависимостей) ----------

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const byte of buf) {
    c ^= byte;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

function makePng(width: number, height: number, rows: number[][]): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type RGB
  const raw = Buffer.alloc(height * (1 + width * 3));
  let pos = 0;
  for (let y = 0; y < height; y++) {
    raw[pos++] = 0; // filter none
    for (let x = 0; x < width; x++) {
      raw[pos++] = rows[y]![x * 3]!;
      raw[pos++] = rows[y]![x * 3 + 1]!;
      raw[pos++] = rows[y]![x * 3 + 2]!;
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

test("render_3d: PNG-декодер — размеры и уникальные цвета", () => {
  const png = makePng(2, 1, [[255, 0, 0, 0, 0, 255]]);
  const img = decodePng(png);
  assert.equal(img.w, 2);
  assert.equal(img.h, 1);
  assert.equal(uniqueColors(img), 2);
  assert.equal(isBlankScene(img), true);

  const single = decodePng(makePng(1, 1, [[10, 20, 30]]));
  assert.equal(uniqueColors(single), 1);
});

test("render_3d: PNG-декодер отвергает не-PNG", () => {
  assert.throws(() => decodePng(Buffer.from("not a png")), /не является PNG/);
});

// Проба 515: центр room почти одноцветный. Оцениваем кадр по всей площади.
test("render_3d: детали по краям проходят при одноцветном центре", () => {
  // Синтетическая PNG с одноцветным центром и деталями по краям.
  const rows = Array.from({ length: 128 }, (_, y) =>
    Array.from({ length: 128 }, (_, x) => y < 48 ? [x % 8 * 32, y, 0] : [255, 255, 255]).flat());
  assert.equal(isBlankScene(decodePng(makePng(128, 128, rows))), false);
});

test("render_3d: init-скрипт живёт в отдельном JS-контексте без переменных Node", () => {
  for (const preset of ["top", "room"] as const) {
    const storage = new Map<string, string>();
    const { camera } = sceneCamera(preset, ROOMS);
    const window = {};
    Object.assign(window, { top: window });
    runInNewContext(`(${initCamera.toString()})(args)`, {
      args: { objectId: "1", planId: "2", camera }, window, EventTarget,
      location: { origin: "https://remplanner.ru" }, localStorage: { setItem: storage.set.bind(storage) },
    });
    const key = "savedCamera";
    assert.deepEqual(JSON.parse(storage.get(`RPlanner_${key}_1_2`)!), camera.saved);
    assert.equal(JSON.parse(storage.get("RPlanner_camByMode_1_2")!).GENERAL, "MainCamera");
  }
});

test("render_3d: разрешён только POST чтения модели, сохранения блокируются", () => {
  const api = "https://remplanner.ru/setup/api/";
  assert.equal(visualRequest("POST", api + "visual/?object_id=1"), "model");
  assert.equal(visualRequest("GET", "https://remplanner.ru/planner/visual/"), "read");
  for (const path of ["visual/save", "visual/save/?object_id=1", "planner/save/", "other/"]) {
    for (const method of ["GET", "POST", "PUT"]) assert.equal(visualRequest(method, api + path), "block");
  }
  assert.equal(visualRequest("POST", "https://example.org/setup/api/visual/"), "block");
});

test("render_3d: чужая планировка в ответе или модели отклоняется до показа в браузере", () => {
  const raw = { object_id: "", plan_id: "2", save_id: "1", data: JSON.stringify({ id: 1, plan_id: 2 }) };
  assert.doesNotThrow(() => checkVisualModel(raw, "1", "2", "1"));
  for (const bad of [{ object_id: "3" }, { plan_id: "3" }, { data: JSON.stringify({ id: 3, plan_id: 2 }) }]) {
    assert.throws(() => checkVisualModel({ ...raw, ...bad }, "1", "2", "1"), { code: "EDITOR_PROJECT_MISMATCH" });
  }
});

// У страницы есть холст и переключатель, но нет данных о проходах Three.js.
// При постобработке камера сцены не участвует в выводе на экран (приёмка 528).
function fakeScene(png: Buffer | ((saved: StorageCamera | null, switched: boolean) => Buffer),
  gl: boolean, saved: StorageCamera | null = topCamera(ROOMS),
  { objectId, planId }: { objectId: string; planId: string } = opts3d) {
  let closed = false, switched = false;
  const select = { value: "MainCamera", dispatchEvent: () => { switched = select.value === "CamOrtho"; } };
  let canvas = {
    width: 320, height: 64,
    getBoundingClientRect: () => ({ x: 0, y: 0, width: 320, height: 64 }),
    getContext: (type: string) => gl && type === "webgl2" ? { isContextLost: () => false } : null,
  };
  const document = { querySelector: (selector: string) =>
    selector === "#camera_type" ? select : selector === "#paint_scene > canvas" ? canvas : null };
  const window = {};
  Object.assign(window, { top: window });
  const storage = new Map<string, string>();
  runInNewContext(`(${initCamera.toString()})(args)`, {
    window, EventTarget, document, location: { origin: "https://remplanner.ru" },
    localStorage: { setItem: storage.set.bind(storage) },
    args: { objectId, planId, camera: { saved, modes: { GENERAL: "MainCamera" } } },
  });
  const page = {
    waitForTimeout: async () => {},
    screenshot: async () => typeof png === "function"
      ? png(JSON.parse(storage.get(`RPlanner_savedCamera_${objectId}_${planId}`) ?? "null"), switched) : png,
    evaluate: async (fn: Function, args: unknown) => runInNewContext(`(${fn.toString()})(args)`, {
      args, Event, window, document, localStorage: { getItem: storage.get.bind(storage) },
    }),
  } as unknown as Page;
  const context = { close: async () => { closed = true; } } as unknown as BrowserContext;
  function replaceCanvas() { canvas = { ...canvas }; }
  return { page, context, select, replaceCanvas, loaded: true, closed: () => closed };
}

test("render_3d: таймаут, белый PNG и потеря WebGL исключают успешный снимок", async () => {
  const white = makePng(1, 1, [[255, 255, 255]]);
  const rich = detailed;
  const failed = { code: "RENDER_3D_EMPTY", hint: /WebGL2/ };
  await assert.rejects(waitStableScene(fakeScene(rich, true), Date.now() - 1), failed);
  await assert.rejects(waitStableScene(fakeScene(white, true), Date.now() + 10), failed);
  await assert.rejects(waitStableScene(fakeScene(rich, false), Date.now() + 1000), failed);
});

async function sceneFixture() {
  const ctx = new ServerContext();
  ctx.session = () => ({ account: true, cookies: [] });
  ctx.authStatus = async () => ({ logged_in: true, tariff: "pro", mode: "account", projects_limit: null, account_email_masked: null });
  const model = JSON.parse(readFileSync(new URL("../fixtures/editor-corridor-3rooms.json", import.meta.url), "utf8")).model;
  async function open(object_id: string, plan_id: string, save_id: string) {
    ctx.loadPlanModel = async () => ({ object_id, plan_id, save_id, model: { ...model, id: object_id, plan_id }, units: "cm" });
    await ctx.open(object_id, plan_id, { anon: false, loaded: { object_id, plan_id, save_id, model, units: "cm" } });
  }
  await open("1", "3", "4");
  return { ctx, open };
}

// Обезличенные выжимки реальных кадров. Восстанавливаем серый PNG из сетки средних яркостей.
function tilePng(key: "initial" | "iso" | "top" | "R1" | "R2"): Buffer {
  const tiles = JSON.parse(readFileSync(new URL("../fixtures/render3d-tiles.json", import.meta.url), "utf8"))[key];
  return pattern((x, y) => Array(3).fill(tiles[Math.floor(y / 8)][Math.floor(x / 40)]));
}

test("530: без матриц Three.js четыре разных PNG попадают в image и файл с метками пресетов", async () => {
  const { ctx } = await sceneFixture();
  const frames = { iso: tilePng("iso"), top: tilePng("top"), R1: tilePng("R1"), R2: tilePng("R2") };
  assert.equal(new Set(Object.values(frames).map(png => png.toString("base64"))).size, 4);
  const initial = tilePng("initial");
  function frame(saved: StorageCamera | null, switched: boolean) {
    if (switched) return frames.iso;
    if (!saved) return initial;
    if (saved.position.y > 1700) return frames.top;
    return saved.position.x < 300 ? frames.R1 : frames.R2;
  }
  let gl = true, closed = () => false;
  const render = planTools(ctx, (session, opts) => capture3d(session, opts, async (_, ids, camera) => {
    const rig = fakeScene(frame, gl, camera.saved, ids);
    closed = rig.closed;
    return rig;
  }, 2000))["render_3d"]!;
  for (const [preset, room, key] of [
    ["iso", undefined, "iso"], ["top", undefined, "top"], ["room", undefined, "R1"], ["room", "_dvxjh", "R2"],
  ] as const) {
    const res = await render.handler({ preset, room, width_px: 320 });
    assert.ok(closed());
    assert.equal(res.isError, undefined);
    const meta = JSON.parse((res.content[1] as { text: string }).text);
    assert.deepEqual([meta.preset, meta.room], [preset, preset === "room" ? key : null]);
    const png = frames[key];
    assert.deepEqual(res.content[0], { type: "image", data: png.toString("base64"), mimeType: "image/png" });
    assert.deepEqual(readFileSync(meta.path), png);
    assert.deepEqual([meta.width_px, meta.height_px, meta.bytes], [320, 64, png.length]);
    if (process.platform !== "win32") assert.equal(statSync(meta.path).mode & 0o777, 0o600);
  }
  gl = false;
  const failure = await render.handler({ preset: "top", width_px: 320 });
  assert.equal(JSON.parse((failure.content[0] as { text: string }).text).code, "RENDER_3D_EMPTY");
  assert.ok(closed());
});

test("518 №1: поставляемая проба исключает запись и блокирует запросы вне visualRequest", () => {
  const path = fileURLToPath(new URL("../../scripts/probes/3d-visual.ts", import.meta.url));
  const script = readFileSync(path, "utf8");
  assert.equal(/\b(saveModel|writeStage|isForced|Workspace)\b|\.save\(/.test(script), false);
  const setup = new URL("../setup.ts", import.meta.url).href;
  const probe = spawnSync(process.execPath, ["--import", setup, path, "--allow-write", "--write-only"],
    { encoding: "utf8", timeout: 5000 });
  assert.equal(probe.status, 1);
  assert.match(probe.stderr, /Проба работает только на чтение/);
  assert.match(script, /serviceWorkers: "block"/);
  assert.match(script, /route\("\*\*\/\*"/);
  assert.match(script, /visualRequest\(req.method\(\), req.url\(\)\)/);
  assert.match(script, /action === "block"[\s\S]*?route.abort\(/);
});

const opts3d = { objectId: "1", planId: "3", saveId: "4", widthPx: 320, rooms: ROOMS, preset: "top" as const };
function pattern(rgb: (x: number, y: number) => number[]): Buffer {
  return makePng(320, 64, Array.from({ length: 64 }, (_, y) =>
    Array.from({ length: 320 }, (_, x) => rgb(x, y)).flat()));
}
const detailed = pattern((x, y) => [x % 256, y, (x * 17) % 256]);

test("518 №2: два плана одного объекта используют разные временные cookies без изменения общей сессии", async () => {
  const session = { cookies: ["object_id", "object_plan_id"].map((name, i) =>
    ({ name, value: String(i + 1), domain: ".remplanner.ru", path: "/", expires: -1 })) };
  const initial = structuredClone(session);
  const seen: string[][] = [];
  for (const planId of ["2", "3", "3"]) {
    await capture3d(session, { ...opts3d, planId }, async (copy, ids, camera) => {
      seen.push(copy.cookies.map(c => c.value));
      return fakeScene(detailed, true, camera.saved, ids);
    });
    assert.deepEqual(session, initial);
  }
  assert.deepEqual(seen, [["1", "2"], ["1", "3"], ["1", "3"]]);
});

test("530: CamOrtho без изменения пикселей не подтверждает iso", async () => {
  const rig = fakeScene(tilePng("initial"), true, null);
  await assert.rejects(capture3d({ cookies: [] }, { ...opts3d, preset: "iso" }, async () => rig, 2000),
    { code: "EDITOR_INCOMPATIBLE", message: /не изменило кадр/ });
  assert.equal(rig.select.value, "CamOrtho");
  assert.ok(rig.closed());
});

test("530: пропавшая или подменённая настройка savedCamera исключает выдачу top и room", async () => {
  for (const [preset, saved] of [["top", null], ["room", topCamera(ROOMS)]] as const) {
    const rig = fakeScene(tilePng("top"), true, saved);
    await assert.rejects(capture3d({ cookies: [] }, { ...opts3d, preset }, async () => rig, 2000),
      { code: "EDITOR_INCOMPATIBLE" });
    assert.ok(rig.closed());
  }
});

test("518 №4: серые поверхности, шум 240–255, локальное пятно и инверсия той же палитры", async () => {
  const surfaces = pattern((x, y) => Array(3).fill(y >= 32 ? 255 : 7 * (Math.floor(x / 40) + 8 * Math.floor(y / 8))));
  const noise = pattern((x, y) => [240 + x % 16, 240 + y % 16, 240 + (x >> 4) % 16]);
  // 7,5% × 7,5% в углу PNG 1600×832 из опыта ревьюера.
  const spot = { w: 1600, h: 832, px: new Uint8Array(1600 * 832 * 4).fill(255) };
  for (let x = 0; x < 120; x++) for (let y = 0; y < 62; y++) {
    spot.px.set([x * 2, y * 4, (x * 17) % 256], (y * spot.w + x) * 4);
  }
  assert.ok(uniqueColors(spot) > 3000);
  assert.ok(isBlankScene(spot));
  const inverse = pattern((x, y) => [255 - x % 256, 255 - y, 255 - (x * 17) % 256]);
  const shot = await waitStableScene(fakeScene(surfaces, true), Date.now() + 2000);
  assert.equal(shot.colors, 33);
  assert.equal(uniqueColors(decodePng(noise)), 4096);
  await assert.rejects(waitStableScene(fakeScene(noise, true), Date.now() + 60), { code: "RENDER_3D_EMPTY" });
  assert.equal(uniqueColors(decodePng(detailed)), uniqueColors(decodePng(inverse)));
  let frames = 0;
  const rig = fakeScene(detailed, true);
  rig.page.screenshot = async () => ++frames === 1 ? detailed : inverse;
  const stable = await waitStableScene(rig, Date.now() + 2000);
  assert.equal(frames, 3);
  assert.equal(stable.png, inverse);
});

test("518 №5: зависший evaluate ограничен дедлайном и временный контекст закрывается", async () => {
  const rig = fakeScene(detailed, true);
  rig.page.evaluate = () => new Promise(() => {});
  const guard = new Promise((_, reject) => setTimeout(() => reject(new Error("таймер не сработал")), 1000).unref());
  const error = { code: "RENDER_3D_EMPTY", hint: /WebGL2/ };
  await assert.rejects(Promise.race([waitStableScene(rig, Date.now() + 30), guard]), error);
  await assert.rejects(Promise.race([capture3d({ cookies: [] }, opts3d, async () => rig, 30), guard]), error);
  assert.ok(rig.closed());
  const opening = fakeScene(detailed, true);
  await assert.rejects(Promise.race([capture3d({ cookies: [] }, opts3d, async (_, __, ___, onContext) => {
    onContext(opening.context);
    return new Promise<never>(() => {});
  }, 30), guard]), error);
  assert.ok(opening.closed());
});

test("518 №6: другая или отсутствующая ревизия visual запрещает снимок", () => {
  for (const save_id of ["5", ""]) {
    assert.throws(() => checkVisualModel({ object_id: "1", plan_id: "3", save_id, data: "{}" }, "1", "3", "4"),
      { code: "RENDER_OUT_OF_SYNC" });
  }
});

test("518 №8: PNG уже запрошенной ширины не выдаётся", async () => {
  await assert.rejects(capture3d({ cookies: [] }, { ...opts3d, widthPx: 600 }, async () => fakeScene(detailed, true)),
    { code: "EDITOR_INCOMPATIBLE", message: /ширин/ });
});

test("530: после смены картинки нужны два одинаковых снимка комнаты подряд", async () => {
  const top = tilePng("top"), room = tilePng("R2");
  const frames = [top, room, top, room, room];
  const rig = fakeScene(() => frames.shift()!, true, roomPose);
  const shot = await capture3d({ cookies: [] }, roomOpts, async () => rig, 2000);
  assert.equal(shot.room, "R2");
  assert.equal(shot.png, room);
  assert.equal(frames.length, 0);
});

test("530: после переключения iso нужна отдельная пара кадров даже при запоздалом change", async () => {
  const initial = tilePng("initial"), iso = tilePng("iso");
  let before = 0, after = 0;
  const rig = fakeScene((_, switched) => {
    if (!switched) { before++; return initial; }
    return ++after === 1 ? initial : iso;
  }, true, null);
  const shot = await capture3d({ cookies: [] }, { ...opts3d, preset: "iso" }, async () => rig, 2000);
  assert.equal(shot.png, iso);
  assert.deepEqual([before, after], [2, 3]);
});

test("520 №3: возврат к плану и ревизии сохраняет запрет на дубль PNG", async () => {
  const { ctx, open } = await sceneFixture();
  const render = planTools(ctx, (session, opts) => capture3d(session, opts,
    async (_, ids, camera) => fakeScene(detailed, true, camera.saved, ids), 2000))["render_3d"]!;
  async function error() {
    const res = await render.handler(room);
    assert.equal(res.isError, true);
    assert.equal(JSON.parse((res.content[0] as { text: string }).text).code, "EDITOR_INCOMPATIBLE");
  }
  assert.equal((await render.handler({ preset: "top", width_px: 320 })).isError, undefined);
  const room = { preset: "room", room: "R1", width_px: 320 };
  await error();
  for (const [object, plan, save] of [["1", "2", "4"], ["2", "3", "4"], ["1", "3", "5"]] as const) {
    await open(object, plan, save);
    assert.equal((await render.handler(room)).isError, undefined);
    await open("1", "3", "4");
    await error();
  }
});

test("520 N2: отказ из-за дубля или смены поколения не публикует PNG", async () => {
  const { ctx } = await sceneFixture();
  let change = false;
  const render = planTools(ctx, async (session, opts) => {
    const shot = await capture3d(session, opts, async (_, ids, camera) => fakeScene(detailed, true, camera.saved, ids), 2000);
    if (change) ctx.workspace().project!.saveId = "5";
    return shot;
  })["render_3d"]!;
  const first = await render.handler({ preset: "top", width_px: 320 });
  assert.equal(first.isError, undefined);
  const files = readdirSync(RENDERS_DIR);
  for (const code of ["EDITOR_INCOMPATIBLE", "WORKSPACE_GENERATION_CHANGED"]) {
    const res = await render.handler({ preset: "room", width_px: 320 });
    assert.equal(res.isError, true);
    assert.equal(JSON.parse((res.content[0] as { text: string }).text).code, code);
    change = true;
  }
  assert.deepEqual(readdirSync(RENDERS_DIR), files);
});

test("520 №9: pageerror, console, ошибка Blob и остановка пробы не раскрывают исходные тексты", async () => {
  const script = readFileSync(new URL("../../scripts/probes/3d-visual.ts", import.meta.url), "utf8");
  // В VM нет доступа к файлам, сети, Chrome и сессии. Выполняем настоящие обработчики пробы.
  const source = stripTypeScriptTypes(script).replace(/^export /gm, "").replace(/^import .*$/gm, "")
    .replace(/const \{ fetchPlannerPage \} = await import\(.*?\);/, "")
    .replace("await main();", "waitScene = async () => ({ marks: [] }); await main();");
  const marker = "probe-marker";
  const failure = new Error("raw-stack https://example.org/visual/?authkey=" + marker);
  const stderr: string[] = [], stdout: string[] = [];
  let report = "", opened = 0;
  const page = {
    on(event: string, handler: Function) {
      if (event === "pageerror") handler(failure);
      if (event === "console") handler({ text: () => "Комнаты: 3 " + failure.message });
    },
    goto() {}, waitForTimeout() {},
    screenshot: ({ style }: { style: string }) => {
      assert.match(style, /visibility: hidden.*#paint_scene > canvas/);
      return detailed;
    },
    evaluate(fn: Function) {
      if (fn.toString().includes("data-object-id")) return { object_id: marker, plan_id: marker };
      if (fn.toString().includes("visualGetRenderAsBlob")) return fn();
      if (fn.toString().includes("toDataURL")) return "data:image/png;base64," + detailed.toString("base64");
      return {};
    },
  };
  const browser = {
    newContext() {
      if (++opened === 8) throw failure; // после четырёх вариантов Chrome
      return { addCookies() {}, route() {}, newPage: () => page, close() {} };
    },
    close: async () => {},
  };
  await runInNewContext(`(async () => { ${source} })()`, {
    Buffer, inflateSync, maskSecrets,
    process: { argv: ["node", "probe"] }, console: { error: (m: string) => stderr.push(m), log: (m: string) => stdout.push(m) },
    chromeCandidates: () => ["fake"], loadSession: () => ({}), STATE_PATH: "", BASE_URL: "", BROWSER_TIMEOUT_MS: 1,
    chromium: { launch: () => browser }, switchSessionObject: () => ({ cookies: [] }), fetchPlannerPage: () => `href="https://example.invalid/?test=${marker}/planner/visual/"`,
    window: { visualGetRenderAsBlob: () => { throw failure; } },
    mkdirSync() {}, readFileSync: () => detailed,
    writeFileSync(path: string, body: string) { if (path.endsWith(".json")) report = body; },
  });
  const result = JSON.parse(report);
  assert.equal(opened, 8);
  assert.equal(result.capture.visual_get_render_as_blob.ok, false);
  assert.ok(result.flags[0].errors.length && result.element.console_counts.length && stderr.length && stdout.length);
  assert.ok([report, ...stdout, ...stderr].every(line => !line.includes(marker) && !line.includes("raw-stack")));
  assert.ok(result.error.code && result.error.hint);
});

test("522 №1: отказы route пробы не выводят query, cookie или заголовки в stderr", () => {
  const script = readFileSync(new URL("../../scripts/probes/3d-visual.ts", import.meta.url), "utf8");
  const source = stripTypeScriptTypes(script.slice(script.indexOf("function cookieArgs"), script.indexOf("async function waitScene")));
  // Playwright вызывает обработчик отдельно от main. Необработанный отказ завершит дочерний процесс.
  const child = spawnSync(process.execPath, ["--unhandled-rejections=strict", "--input-type=module"], {
    encoding: "utf8", timeout: 5000, input: `
      const BASE_URL = "", BROWSER_TIMEOUT_MS = 1, visualRequest = method => method;
      ${source}
      let handler, aborts = 0;
      const context = { addCookies() {}, route(_, cb) { handler = cb }, newPage: () => ({ on() {}, goto() {} }) };
      const v = await openVisual({ newContext: () => context }, []);
      const fail = async () => { throw Error("https://example.invalid/?test=queryMark Cookie: cookieMark Authorization: headerMark") };
      for (const stage of ["fetch", "fulfill", "continue", "ok"]) {
        const route = {
          request: () => ({ method: () => stage === "continue" ? "read" : "model", url: () => "" }),
          abort: async () => { aborts++; await fail() }, continue: fail,
          fetch: stage === "fetch" ? fail : async () => ({ text: () => JSON.stringify({ save_id: "queryMark", plan_id: 3 }) }),
          fulfill: stage === "fulfill" ? fail : async () => {}
        };
        await handler(route);
      }
      console.log(JSON.stringify({ aborts, errors: v.errors, payloads: v.payloads }));
    `,
  });
  assert.equal(/queryMark|cookieMark|headerMark/.test(child.stderr + child.stdout), false);
  assert.equal(child.status, 0);
  const result = JSON.parse(child.stdout);
  assert.equal(result.aborts, 3);
  assert.ok(result.errors.some((e: { code: string; hint: string }) => e.code === "ROUTE_FAILED" && e.hint));
  assert.equal(result.payloads.at(-1).save_id, null);
  assert.equal(result.payloads.at(-1).plan_id, 3);
});

test("522 №7: документирован только режим чтения пробы, каждый прежний флаг отклоняется отдельно", () => {
  const path = fileURLToPath(new URL("../../scripts/probes/3d-visual.ts", import.meta.url));
  for (const flag of ["--allow-write", "--write-only"]) {
    const child = spawnSync(process.execPath, ["--import", new URL("../setup.ts", import.meta.url).href, path, flag],
      { encoding: "utf8", timeout: 5000 });
    assert.equal(child.status, 1);
    assert.match(child.stderr, /Проба работает только на чтение/);
  }
  assert.match(readFileSync(new URL("../../README.md", import.meta.url), "utf8"), /3d-visual\.ts` работает только на чтение/);
});

test("522 №6: таймаут fetch в обработчике visual даёт RENDER_3D_EMPTY и abort", async () => {
  const script = readFileSync(new URL("../../src/render3d.ts", import.meta.url), "utf8");
  const source = stripTypeScriptTypes(script.slice(script.indexOf("async function open3dPage"), script.indexOf("async function canvasBox")));
  let handler!: (route: object) => Promise<void>;
  const context = {
    newPage: () => ({ on() {}, goto() {}, evaluate: () => ({ objectId: "1", planId: "3" }) }),
    route(_: string, cb: typeof handler) { handler = cb; }, addInitScript() {},
  };
  const open = runInNewContext(source + "\nopen3dPage", {
    getSharedBrowser: () => ({ newContext: () => context }), newContextOptions: () => ({}), globalLimiter: { acquire() {} },
    URL, BROWSER_TIMEOUT_MS: 1, BASE_URL: "", visualRequest, initCamera, McpError, playwrightErrors,
    emptySceneError: () => new McpError("RENDER_3D_EMPTY", "timeout"),
  });
  const rig = await open({ cookies: [] }, opts3d, {}, () => {});
  let aborted = false;
  await handler({
    request: () => ({ method: () => "POST", url: () => "https://remplanner.ru/setup/api/visual/?object_id=1" }),
    fetch: async () => { throw new playwrightErrors.TimeoutError("timeout"); },
    abort: async () => { aborted = true; },
  });
  assert.ok(aborted);
  assert.equal(rig.failure.code, "RENDER_3D_EMPTY");
});

test("522 №8: одиночная линия и полоса на стыке ячеек в обеих осях не образуют сцену", () => {
  for (const line of [(x: number, y: number) => y === 2, (x: number, y: number) => y >= 7 && y <= 9,
    (x: number) => x >= 39 && x <= 41]) {
    assert.ok(isBlankScene(decodePng(pattern((x, y) => Array(3).fill(line(x, y) ? 0 : 255)))));
  }
});

const roomOpts = { ...opts3d, preset: "room" as const, roomRef: "R2" };
const roomPose = sceneCamera("room", ROOMS, "R2").camera.saved!;

for (const [name, line] of [
  ["рамка", (x: number, y: number) => !x || !y || x === 319 || y === 63],
  ["перекрестие", (x: number, y: number) => x === 160 || y === 32],
  ["диагональ", (x: number, y: number) => Math.floor(x / 5) === y],
  ["сетка", (x: number, y: number) => x % 8 < 2 || y % 8 < 2],
] as const) {
  test(`525 №1: ${name} на пустом холсте не подтверждает сцену R2`, async () => {
    const png = pattern((x, y) => Array(3).fill(line(x, y) ? 0 : 255));
    const rig = fakeScene(png, true, roomPose);
    await assert.rejects(capture3d({ cookies: [] }, roomOpts, async () => rig, 100),
      { code: "RENDER_3D_EMPTY", hint: /WebGL2/ });
    assert.ok(rig.closed());
    assert.ok(isBlankScene(decodePng(png)));
  });
}

test("525 №1: серая сетка с 33 оттенками сама по себе пуста", () => {
  const grid = pattern((x, y) => Array(3).fill(x % 16 && y % 8 ? 240 : (x + y) % 32));
  assert.ok(isBlankScene(decodePng(grid)));
});

test("525 №1: простая комната с однотонной стеной и полом проходит даже при двух цветах", async () => {
  const png = pattern((x, y) => Array(3).fill(x > 40 && x < 280 && y > 8 && y < 54 ? 190 : 255));
  const shot = await capture3d({ cookies: [] }, roomOpts, async () => fakeScene(png, true, roomPose), 2000);
  assert.equal(shot.uniqueColors, 2);
});

for (const stage of ["внутри screenshot", "между снимками"] as const) {
  test(`530: замена canvas ${stage} требует новой пары снимков`, async () => {
    const rig = fakeScene(detailed, true, roomPose);
    let frames = 0;
    rig.page.waitForTimeout = async () => {
      if (stage === "между снимками" && frames === 1) rig.replaceCanvas();
    };
    rig.page.screenshot = async () => {
      if (++frames === 2 && stage === "внутри screenshot") rig.replaceCanvas();
      return detailed;
    };
    const shot = await capture3d({ cookies: [] }, roomOpts, async () => rig, 2000);
    assert.equal(shot.room, "R2");
    assert.equal(frames, stage === "между снимками" ? 3 : 4);
  });
}
