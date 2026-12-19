// T23: чистая часть render_3d — камеры пресетов, разрешение комнаты, признак пустого кадра,
// PNG-декодер для подсчёта уникальных цветов. Живой Chrome не нужен.
import test from "node:test";
import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import { readFileSync, statSync } from "node:fs";
import type { BrowserContext, Page } from "playwright-core";
import { deflateSync } from "node:zlib";
import {
  RENDER_3D_MIN_COLORS,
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

test("render_3d: пустой кадр определяется по числу цветов", () => {
  assert.equal(isBlankScene(1), true);
  assert.equal(isBlankScene(RENDER_3D_MIN_COLORS - 1), true);
  assert.equal(isBlankScene(RENDER_3D_MIN_COLORS), false);
  assert.equal(isBlankScene(9127), false);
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
  assert.equal(isBlankScene(uniqueColors(img)), true);

  const single = decodePng(makePng(1, 1, [[10, 20, 30]]));
  assert.equal(uniqueColors(single), 1);
});

test("render_3d: PNG-декодер отвергает не-PNG", () => {
  assert.throws(() => decodePng(Buffer.from("not a png")), /не является PNG/);
});

// Проба 515: измерения по PNG 1600×1000, окно 1600×832 с y=100.
// Фикстура хранит только числа, без изображений квартиры и элементов ЛК.
test("render_3d: полный кадр room проходит даже при 54 цветах в центре, ошибка WebGL не проходит", () => {
  for (const colors of [20576, 11946, 11441, 5232]) assert.equal(isBlankScene(colors), false);
  for (const colors of [1, 2555]) assert.equal(isBlankScene(colors), true);
  // Синтетическая PNG с одноцветным центром и деталями по краям.
  const rows = Array.from({ length: 128 }, (_, y) =>
    Array.from({ length: 128 }, (_, x) => y < 48 ? [x, y, 0] : [255, 255, 255]).flat());
  assert.equal(isBlankScene(uniqueColors(decodePng(makePng(128, 128, rows)))), false);
});

test("render_3d: init-скрипт живёт в отдельном JS-контексте без переменных Node", () => {
  for (const preset of ["top", "room"] as const) {
    const storage = new Map<string, string>();
    const { camera } = sceneCamera(preset, ROOMS);
    const window = {};
    Object.assign(window, { top: window });
    runInNewContext(`(${initCamera.toString()})(args)`, {
      args: { objectId: "1", planId: "2", camera }, window,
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
  assert.doesNotThrow(() => checkVisualModel(raw, "1", "2"));
  for (const bad of [{ object_id: "3" }, { plan_id: "3" }, { data: JSON.stringify({ id: 3, plan_id: 2 }) }]) {
    assert.throws(() => checkVisualModel({ ...raw, ...bad }, "1", "2"), { code: "EDITOR_PROJECT_MISMATCH" });
  }
});

function fakeScene(png: Buffer, gl: boolean, expectedSaved: unknown = topCamera(ROOMS)) {
  let closed = false;
  let tour = false;
  const select = { value: "MainCamera", dispatchEvent: () => {} };
  const page = {
    waitForTimeout: async () => {},
    screenshot: async () => png,
    evaluate: async (fn: Function, args: unknown) => runInNewContext(`(${fn.toString()})(args)`, {
      args,
      Event,
      localStorage: { getItem: (key: string) => JSON.stringify(key.includes("savedCamera") ? expectedSaved : null) },
      document: { querySelector: (selector: string) => {
        if (selector === "#camera_type") return select;
        if (selector === "#enter_tour_mode") return { click: () => { tour = true; } };
        if (selector === "#tour_mode_switch.active") return tour;
        if (selector !== "#paint_scene > canvas") return null;
        return {
          getBoundingClientRect: () => ({ x: 0, y: 0, width: 320, height: 64 }),
          getContext: () => gl ? { isContextLost: () => false } : null,
        };
      } },
    }),
  } as unknown as Page;
  const context = { close: async () => { closed = true; } } as unknown as BrowserContext;
  return { page, context, loaded: true, closed: () => closed };
}

test("render_3d: таймаут, белый PNG и потеря WebGL исключают успешный снимок", async () => {
  const white = makePng(1, 1, [[255, 255, 255]]);
  const rich = makePng(64, 64, Array.from({ length: 64 }, (_, y) =>
    Array.from({ length: 64 }, (_, x) => [x, y, 0]).flat()));
  const failed = { code: "RENDER_3D_EMPTY", hint: /WebGL2/ };
  await assert.rejects(waitStableScene(fakeScene(rich, true), Date.now() - 1), failed);
  await assert.rejects(waitStableScene(fakeScene(white, true), Date.now() + 10), failed);
  await assert.rejects(waitStableScene(fakeScene(rich, false), Date.now() + 1000), failed);
});

test("render_3d: сохраняется проверенный PNG, контекст закрывается и при ошибке", async () => {
  const png = makePng(320, 64, Array.from({ length: 64 }, (_, y) =>
    Array.from({ length: 320 }, (_, x) => [x % 256, y, 0]).flat()));
  for (const [preset, gl] of [["iso", true], ["top", true], ["room", true], ["top", false]] as const) {
    const opts = { preset, objectId: "1", planId: "2", widthPx: 320, rooms: ROOMS, roomRef: preset === "room" ? "R2" : undefined };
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
