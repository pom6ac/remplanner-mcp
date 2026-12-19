// T23: чистая часть render_3d — камеры пресетов, разрешение комнаты, признак пустого кадра,
// PNG-декодер для подсчёта уникальных цветов. Живой Chrome не нужен.
import test from "node:test";
import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { readFileSync, statSync } from "node:fs";
import type { BrowserContext, Page } from "playwright-core";
import { deflateSync } from "node:zlib";
import {
  type StorageCamera,
  decodePng,
  isBlankScene,
  initCamera,
  checkVisualModel,
  visualRequest,
  render3dToFile,
  waitStableScene,
  resolveRoom,
  roomWalkerCamera,
  roomsBounds,
  sceneCamera,
  topCamera,
  uniqueColors,
} from "../../src/render3d.ts";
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
  assert.equal(iso.camera.walker, null);
  assert.deepEqual(iso.camera.modes, { GENERAL: "MainCamera" });

  const top = sceneCamera("top", ROOMS);
  assert.ok(top.camera.saved !== null);
  assert.equal(top.camera.modes.GENERAL, "MainCamera");

  const room = sceneCamera("room", ROOMS, "R2");
  assert.equal(room.room, "R2");
  // вид из комнаты — общая камера внутри помещения (savedCamera), тур-режим не используется
  assert.equal(room.camera.walker, null);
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
    Array.from({ length: 128 }, (_, x) => y < 48 ? [x, y, 0] : [255, 255, 255]).flat());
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

// Отдельный JS-контекст. Сигнал камеры возникает только после вызова render
// заглушки Three.js r157. Пустой обработчик change не двигает камеру.
function fakeScene(png: Buffer, gl: boolean, saved: StorageCamera | null = topCamera(ROOMS), ignoreCamera = false) {
  let closed = false, switched = false;
  const select = { value: "MainCamera", dispatchEvent: () => { switched = !ignoreCamera; } };
  const canvas = {
    getBoundingClientRect: () => ({ x: 0, y: 0, width: 320, height: 64 }),
    getContext: () => gl ? { isContextLost: () => false } : null,
  };
  const document = { querySelector: (selector: string) =>
    selector === "#camera_type" ? select : selector === "#paint_scene > canvas" ? canvas : null };
  const window = { __THREE_DEVTOOLS__: new EventTarget() };
  Object.assign(window, { top: window });
  const storage = new Map<string, string>();
  runInNewContext(`(${initCamera.toString()})(args)`, {
    window, EventTarget, document, location: { origin: "https://remplanner.ru" },
    localStorage: { setItem: storage.set.bind(storage) },
    args: { objectId: "1", planId: "2", camera: { saved, modes: { GENERAL: "MainCamera" } } },
  });
  const renderer = { isWebGLRenderer: true, domElement: canvas, render(_scene: object, _camera: object) {} };
  window.__THREE_DEVTOOLS__.dispatchEvent(new CustomEvent("observe", { detail: renderer }));
  const base = pattern((x, y) => [y, x % 256, (x * 19) % 256]);
  const page = {
    waitForTimeout: async () => {},
    screenshot: async () => {
      const cam = !ignoreCamera && saved ? saved : { position: { x: 10, y: 20, z: 10 }, target: { x: 0, y: 0, z: 0 } };
      const { position: p, target: t } = cam;
      const back = [p.x - t.x, p.y - t.y, p.z - t.z];
      const elements = [...Array(8).fill(0), ...back.map(v => v / Math.hypot(...back)), 0, p.x, p.y, p.z, 1];
      renderer.render({ isScene: true }, { isOrthographicCamera: switched, matrixWorld: { elements } });
      return !saved && !switched && !ignoreCamera ? base : png;
    },
    evaluate: async (fn: Function, args: unknown) => runInNewContext(`(${fn.toString()})(args)`, {
      args, Event, window, document, localStorage: { getItem: storage.get.bind(storage) },
    }),
  } as unknown as Page;
  const context = { close: async () => { closed = true; } } as unknown as BrowserContext;
  return { page, context, loaded: true, closed: () => closed };
}

test("render_3d: таймаут, белый PNG и потеря WebGL исключают успешный снимок", async () => {
  const white = makePng(1, 1, [[255, 255, 255]]);
  const rich = detailed;
  const failed = { code: "RENDER_3D_EMPTY", hint: /WebGL2/ };
  await assert.rejects(waitStableScene(fakeScene(rich, true), Date.now() - 1), failed);
  await assert.rejects(waitStableScene(fakeScene(white, true), Date.now() + 10), failed);
  await assert.rejects(waitStableScene(fakeScene(rich, false), Date.now() + 1000), failed);
});

test("render_3d: сохраняется проверенный PNG, контекст закрывается и при ошибке", async () => {
  const png = detailed;
  for (const [preset, gl] of [["iso", true], ["top", true], ["room", true], ["top", false]] as const) {
    const opts = { preset, objectId: "1", planId: "2", saveId: "1", widthPx: 320, rooms: ROOMS, roomRef: preset === "room" ? "R2" : undefined };
    const rig = fakeScene(png, gl, sceneCamera(preset, ROOMS, opts.roomRef).camera.saved);
    const result = render3dToFile({ cookies: [] }, opts, async () => rig);
    if (gl) {
      const shot = await result;
      assert.equal(shot.preset, preset);
      assert.equal(shot.room, opts.roomRef ?? null);
      assert.deepEqual(readFileSync(shot.path), png);
      assert.equal(shot.base64, png.toString("base64"));
      assert.deepEqual([shot.widthPx, shot.heightPx, shot.bytes], [320, 64, png.length]);
      if (process.platform !== "win32") assert.equal(statSync(shot.path).mode & 0o777, 0o600);
    } else await assert.rejects(result, { code: "RENDER_3D_EMPTY" });
    assert.ok(rig.closed());
  }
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
    await render3dToFile(session, { ...opts3d, planId }, async (copy) => {
      seen.push(copy.cookies.map(c => c.value));
      return fakeScene(detailed, true);
    });
    assert.deepEqual(session, initial);
  }
  assert.deepEqual(seen, [["1", "2"], ["1", "3"], ["1", "3"]]);
});

test("518 №3: игнорирование savedCamera и change при неизменном PNG исключает успех", async () => {
  for (const preset of ["iso", "top", "room"] as const) {
    const rig = fakeScene(detailed, true, sceneCamera(preset, ROOMS).camera.saved, true);
    await assert.rejects(render3dToFile({ cookies: [] }, { ...opts3d, preset }, async () => rig),
      { code: "EDITOR_INCOMPATIBLE" });
    assert.ok(rig.closed());
  }
});

test("518 №4: содержательная серая сетка, шум 240–255, локальное пятно и инверсия той же палитры", async () => {
  const grid = pattern((x, y) => Array(3).fill(x % 16 && y % 8 ? 240 : (x + y) % 32));
  const noise = pattern((x, y) => [240 + x % 16, 240 + y % 16, 240 + (x >> 4) % 16]);
  // 7,5% × 7,5% в углу PNG 1600×832 из опыта ревьюера.
  const spot = { w: 1600, h: 832, px: new Uint8Array(1600 * 832 * 4).fill(255) };
  for (let x = 0; x < 120; x++) for (let y = 0; y < 62; y++) {
    spot.px.set([x * 2, y * 4, (x * 17) % 256], (y * spot.w + x) * 4);
  }
  assert.ok(uniqueColors(spot) > 3000);
  assert.ok(isBlankScene(spot));
  const inverse = pattern((x, y) => [255 - x % 256, 255 - y, 255 - (x * 17) % 256]);
  const shot = await waitStableScene(fakeScene(grid, true), Date.now() + 2000);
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
  await assert.rejects(Promise.race([render3dToFile({ cookies: [] }, opts3d, async () => rig, 30), guard]), error);
  assert.ok(rig.closed());
  const opening = fakeScene(detailed, true);
  await assert.rejects(Promise.race([render3dToFile({ cookies: [] }, opts3d, async (_, __, ___, onContext) => {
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
  await assert.rejects(render3dToFile({ cookies: [] }, { ...opts3d, widthPx: 600 }, async () => fakeScene(detailed, true)),
    { code: "EDITOR_INCOMPATIBLE", message: /ширин/ });
});

test("518 №3: за стеной даже в пределах допуска 5 см и при неверном направлении камера отклоняется", async () => {
  const rooms = [rect("_r1", 0, 0, 12, 300)];
  const saved = sceneCamera("room", rooms).camera.saved!;
  const outside = { ...saved, position: { ...saved.position, x: -1 }, target: { ...saved.target, x: saved.target.x - 4 } };
  const reverse = { ...saved, target: { ...saved.target, z: 0 } };
  for (const actual of [outside, reverse]) {
    const rig = fakeScene(detailed, true, actual);
    await assert.rejects(render3dToFile({ cookies: [] }, { ...opts3d, preset: "room", rooms }, async () => rig),
      { code: "EDITOR_INCOMPATIBLE" });
  }
});
