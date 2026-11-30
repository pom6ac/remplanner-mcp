// Этап 495: стяжка (лист «Стяжка», план floor_cap) — floor_cap_set/floor_cap_remove.
// Формат записей — эталон живого клика tests/fixtures/ui-ref-cap-wet.json
// (проба 495: serialize класса Cap бандла 429 — {polygon, exist} + при exist
// {id, type, height, finish, pc, area_childs}; height в см модели, умолчание
// клика 8 см; cap_finish — finish=1, type="", height=0).
// Покрыто: формат по эталону, толщина (умолчание/явная/сохранение/смена kind),
// cap_finish, отказы, remove (форма Cap.delete), зона (zoneIndex), PRO-гейт
// (free/pro; снятие не гейтится), потери при перепланировке
// (finishCompare/finishLossHint — как у пола/потолка), компактный model_get,
// album_check (применимость листа floor_cap), finish_get.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Model } from "../../src/model/types.ts";
import {
  setCapFinish, removeCapFinish, capFinishZones, CAP_KINDS,
  finishCompare, finishLossHint, FINISH_LOSS_REGISTRY, finishList,
} from "../../src/model/finish.ts";
import { compactModel } from "../../src/model/compact.ts";
import { sheetChecklist } from "../../src/album/checklist.ts";
import { buildServer } from "../../src/server.ts";
import { ServerContext } from "../../src/server/context.ts";
import { McpError } from "../../src/errors.ts";

const ROOT = join(import.meta.dirname, "..", "..");
const CORRIDOR = join(ROOT, "tests/fixtures/editor-corridor-3rooms.json");

function corridorModel(): Model {
  return structuredClone((JSON.parse(readFileSync(CORRIDOR, "utf8")) as { model: Model }).model);
}

function roomsOf(m: Model): Record<string, Record<string, unknown>> {
  return (m.rooms2 ?? {}) as Record<string, Record<string, unknown>>;
}

function firstRoomId(m: Model): string {
  const id = Object.keys(roomsOf(m))[0];
  assert.ok(id, "в фикстуре есть комната");
  return id!;
}

const REF = JSON.parse(readFileSync(join(ROOT, "tests/fixtures/ui-ref-cap-wet.json"), "utf8")) as {
  record_format: { live_entry: Record<string, unknown>; cap_finish_entry: Record<string, unknown>; removed_entry: Record<string, unknown> };
};

/** Комната-эталон: контур как в фикстуре (300×250, координаты целые). */
function etalonModel(): { m: Model; rid: string } {
  const polygon = [
    { x: 300, y: 0 }, { x: 300, y: 250 }, { x: 0, y: 250 }, { x: 0, y: 0 },
  ];
  const m = {
    walls: {},
    rooms2: { r1: { polygon, pc: { x: 150, y: 125 } } },
  } as unknown as Model;
  return { m, rid: "r1" };
}

// ---------- формат записи по эталону пробы 495 ----------

test("495: эталон живого клика — запись cap_wet совпадает с формой Cap.serialize (поля/значения по умолчанию)", () => {
  const live = REF.record_format.live_entry as Record<string, unknown>;
  const { m, rid } = etalonModel();
  const res = setCapFinish(m, rid, "cap_wet");
  const room = roomsOf(m)[rid]!;
  const caps = room["caps"] as Array<Record<string, unknown>>;
  assert.equal(caps.length, 1);
  const entry = caps[0]!;
  assert.equal(entry["exist"], true);
  // состав полей — как у живого клика (Cap.serialize)
  assert.deepEqual(Object.keys(entry).sort(), Object.keys(live).sort());
  assert.equal(entry["type"], "cap_wet");
  assert.equal(entry["height"], 8, "умолчание клика — height 8 см");
  assert.equal(entry["finish"], 0);
  assert.deepEqual(entry["polygon"], live["polygon"]);
  assert.deepEqual(entry["pc"], live["pc"]);
  assert.deepEqual(entry["area_childs"], {});
  assert.equal(typeof res.id, "string");
  assert.match(res.id, /^_cap/);
  assert.equal(res.zone, 1, "номер зоны — с 1 (ревью 496 №3)");
  assert.equal(res.already, false);
});

test("495: cap_finish — finish=1, type/height не трогаются (бандл: клик пишет только finish=1); повторный вызов — already", () => {
  const { m, rid } = etalonModel();
  const first = setCapFinish(m, rid, "cap_finish");
  assert.equal(first.already, false);
  const entry = ((roomsOf(m)[rid]!["caps"] as Array<Record<string, unknown>>))[0]!;
  // состав полей — как у клика cap_finish (type="" — только нивелирующая)
  assert.deepEqual(Object.keys(entry).sort(), Object.keys(REF.record_format.cap_finish_entry).sort());
  assert.equal(entry["finish"], 1);
  assert.equal(entry["type"], "");
  assert.equal(entry["height"], 0);
  // повторный вызов — no-op
  const second = setCapFinish(m, rid, "cap_finish");
  assert.equal(second.already, true);
  assert.equal(second.id, first.id, "id прежней записи сохраняется");
});

test("495: толщина — thickness_mm задаёт height (мм/10); без thickness_mm заданная сохраняется; height 0/нет — умолчание 8 см", () => {
  const { m, rid } = etalonModel();
  setCapFinish(m, rid, "cap_wet", { thicknessMm: 65 });
  assert.equal(((roomsOf(m)[rid]!["caps"] as Array<Record<string, unknown>>))[0]!["height"], 6.5);
  // смена kind без thickness — заданная толщина сохраняется (клик бандла)
  setCapFinish(m, rid, "cap_dry");
  assert.equal(((roomsOf(m)[rid]!["caps"] as Array<Record<string, unknown>>))[0]!["height"], 6.5);
  assert.equal(((roomsOf(m)[rid]!["caps"] as Array<Record<string, unknown>>))[0]!["type"], "cap_dry");
  // height 0 (контекстное меню) → следующий клик ставит умолчание 8
  const entry = ((roomsOf(m)[rid]!["caps"] as Array<Record<string, unknown>>))[0]!;
  entry["height"] = 0;
  setCapFinish(m, rid, "cap_halfwet");
  assert.equal(((roomsOf(m)[rid]!["caps"] as Array<Record<string, unknown>>))[0]!["height"], 8);
  // повторный тот же kind без thickness — already (no-op, как клик)
  const again = setCapFinish(m, rid, "cap_halfwet");
  assert.equal(again.already, true);
});

test("495: отказы — неизвестный kind, thickness_mm вне диапазона, thickness_mm с cap_finish, zone вне диапазона, неизвестная комната; модель не меняется", () => {
  const { m, rid } = etalonModel();
  const before = JSON.stringify(m);
  assert.throws(() => setCapFinish(m, rid, "cap_other" as never), (e: unknown) => e instanceof McpError && e.code === "INVALID_ARGUMENT");
  assert.throws(() => setCapFinish(m, rid, "cap_wet", { thicknessMm: 0 }), (e: unknown) => e instanceof McpError && e.code === "INVALID_ARGUMENT");
  assert.throws(() => setCapFinish(m, rid, "cap_wet", { thicknessMm: 2000 }), (e: unknown) => e instanceof McpError && e.code === "INVALID_ARGUMENT");
  assert.throws(() => setCapFinish(m, rid, "cap_finish", { thicknessMm: 65 }), (e: unknown) => e instanceof McpError && (e as McpError).message.includes("cap_finish"));
  assert.throws(() => setCapFinish(m, rid, "cap_wet", { zone: 5 }), (e: unknown) => e instanceof McpError && e.code === "INVALID_ARGUMENT");
  assert.throws(() => setCapFinish(m, "R99", "cap_wet"), (e: unknown) => e instanceof McpError && e.code === "NOT_FOUND");
  assert.equal(JSON.stringify(m), before, "модель не изменилась");
});

test("495: remove — форма Cap.delete ({polygon, exist:false} без id); без zone — все живые зоны; повторное — removed 0", () => {
  const { m, rid } = etalonModel();
  setCapFinish(m, rid, "cap_wet", { thicknessMm: 80 });
  const removed = removeCapFinish(m, rid);
  assert.equal(removed.removed, 1);
  const entry = ((roomsOf(m)[rid]!["caps"] as Array<Record<string, unknown>>))[0]!;
  assert.deepEqual(Object.keys(entry).sort(), Object.keys(REF.record_format.removed_entry).sort(), "форма ластика — polygon+exist, id не сохраняется");
  assert.deepEqual(entry["polygon"], REF.record_format.removed_entry["polygon"], "полигон снятой записи сохраняется");
  const again = removeCapFinish(m, rid);
  assert.equal(again.removed, 0);
  // снятие при отсутствии caps — холостое, контейнер создаётся заглушкой
  const { m: m2, rid: rid2 } = etalonModel();
  delete (roomsOf(m2)[rid2] as Record<string, unknown>)["caps"];
  const r2 = removeCapFinish(m2, rid2);
  assert.equal(r2.removed, 0);
  assert.equal(((roomsOf(m2)[rid2]!["caps"] as Array<Record<string, unknown>>)).length, 1, "заглушка exist:false создана");
});

test("495: зоны — zone (с 1) применяет запись к нужной зоне; чтение capFinishZones; remove по зоне", () => {
  const { m, rid } = etalonModel();
  const room = roomsOf(m)[rid]!;
  // зоны режутся zone_floor_cap-делителями: имитируем 2 зоны-записи caps
  room["caps"] = [
    { exist: false, polygon: [{ x: 300, y: 0 }, { x: 300, y: 250 }, { x: 0, y: 250 }, { x: 0, y: 0 }] },
    { exist: false, polygon: [{ x: 150, y: 0 }, { x: 300, y: 0 }, { x: 300, y: 250 }, { x: 150, y: 250 }] },
  ];
  setCapFinish(m, rid, "cap_wet", { zone: 2, thicknessMm: 50 });
  const zones = capFinishZones(roomsOf(m)[rid]!);
  assert.equal(zones.length, 1);
  assert.equal(zones[0]!.index, 1);
  assert.equal(zones[0]!.type, "cap_wet");
  assert.equal(zones[0]!.heightCm, 5);
  // remove по zone 1 — живая зона 2 не трогается
  const removed = removeCapFinish(m, rid, { zone: 1 });
  assert.equal(removed.removed, 0);
  assert.equal(capFinishZones(roomsOf(m)[rid]!).length, 1);
  const removed2 = removeCapFinish(m, rid, { zone: 2 });
  assert.equal(removed2.removed, 1);
  assert.equal(capFinishZones(roomsOf(m)[rid]!).length, 0);
  // границы диапазона: zone 0 и zone 3 (зон 2) — отказ
  assert.throws(() => setCapFinish(m, rid, "cap_wet", { zone: 0 }), (e: unknown) => e instanceof McpError && e.code === "INVALID_ARGUMENT");
  assert.throws(() => removeCapFinish(m, rid, { zone: 3 }), (e: unknown) => e instanceof McpError && e.code === "INVALID_ARGUMENT");
});

// ---------- ревью 496 №3: единое соглашение номеров зон (с 1) ----------

const FULL_POLY = [{ x: 300, y: 0 }, { x: 300, y: 250 }, { x: 0, y: 250 }, { x: 0, y: 0 }];
const RIGHT_HALF = [{ x: 300, y: 0 }, { x: 300, y: 250 }, { x: 150, y: 250 }, { x: 150, y: 0 }];
const LEFT_HALF = [{ x: 150, y: 0 }, { x: 150, y: 250 }, { x: 0, y: 250 }, { x: 0, y: 0 }];

/** Комната с двумя зонами-записями caps (как после zone_floor_cap). */
function twoZoneModel(): { m: Model; rid: string } {
  const { m, rid } = etalonModel();
  (roomsOf(m)[rid] as Record<string, unknown>)["caps"] = [
    { exist: false, polygon: structuredClone(FULL_POLY) },
    { exist: false, polygon: structuredClone(RIGHT_HALF) },
  ];
  return { m, rid };
}

test("497 №3: сквозной — номер зоны из finish_get передаётся в floor_cap_remove без преобразования и удаляет именно эту зону; последний номер — граница", () => {
  const { m, rid } = twoZoneModel();
  setCapFinish(m, rid, "cap_wet", { zone: 1, thicknessMm: 80 });
  setCapFinish(m, rid, "cap_dry", { zone: 2, thicknessMm: 50 });
  // чтение — публичный слой finish_get (finishList): zone с 1
  const rec = finishList(m, rid)[0] as unknown as { caps: Array<{ zone: number; kind: string; thickness_mm: number; finish: boolean }> };
  assert.deepEqual(rec.caps, [
    { zone: 1, kind: "cap_wet", thickness_mm: 80, finish: false },
    { zone: 2, kind: "cap_dry", thickness_mm: 50, finish: false },
  ]);
  // тот же номер — в компактном model_get
  const cm = compactModel(m, []);
  const cmRoom = cm.rooms.find((r) => r.id === "R1")!;
  assert.deepEqual(cmRoom.caps, rec.caps, "compact: те же номера зон, что в finish_get");
  // номер из чтения — в remove без преобразования; удаляется именно эта зона
  const dryZone = rec.caps.find((c) => c.kind === "cap_dry")!.zone;
  const removed = removeCapFinish(m, rid, { zone: dryZone });
  assert.equal(removed.removed, 1);
  const left = finishList(m, rid)[0] as unknown as { caps: Array<{ zone: number; kind: string }> };
  assert.deepEqual(left.caps, [{ zone: 1, kind: "cap_wet", thickness_mm: 80, finish: false }], "соседняя зона не тронута");
  // граничный последний номер: set/remove последней зоны работают, за пределами — отказ
  assert.equal(setCapFinish(m, rid, "cap_halfwet", { zone: 2, thicknessMm: 65 }).zone, 2, "последний номер принимается");
  assert.equal(removeCapFinish(m, rid, { zone: 2 }).removed, 1, "последний номер снимается");
  assert.throws(() => setCapFinish(m, rid, "cap_wet", { zone: 3 }), (e: unknown) => e instanceof McpError && e.code === "INVALID_ARGUMENT");
  assert.throws(() => removeCapFinish(m, rid, { zone: 3 }), (e: unknown) => e instanceof McpError && e.code === "INVALID_ARGUMENT");
  assert.throws(() => setCapFinish(m, rid, "cap_wet", { zone: 0 }), (e: unknown) => e instanceof McpError && e.code === "INVALID_ARGUMENT");
});

// ---------- ревью 496 №4: сверка стяжки с привязкой зона↔полигон ----------

test("497 №4: перестановка wet/dry между зонами — проблема и в normalize, и в save (мультимножество сигнатур совпадает)", () => {
  const { m, rid } = twoZoneModel();
  setCapFinish(m, rid, "cap_wet", { zone: 1, thicknessMm: 80 });
  setCapFinish(m, rid, "cap_dry", { zone: 2, thicknessMm: 50 });
  const exp = structuredClone(roomsOf(m));
  // перестановка материалов между зонами: полигоны на месте, типы обменяны
  const swapped = structuredClone(roomsOf(m));
  const caps = swapped[rid]!["caps"] as Array<Record<string, unknown>>;
  [caps[0]!["type"], caps[1]!["type"]] = [caps[1]!["type"], caps[0]!["type"]];
  for (const mode of ["normalize", "save"] as const) {
    const res = finishCompare(exp, swapped, m.walls, m.walls, mode);
    assert.ok(
      res.problems.some((p) => p.includes("стяжка")),
      `${mode}: перестановка wet/dry красится: ${JSON.stringify(res.problems)}`,
    );
  }
});

test("497 №4: save — обе стороны соответствия: снятая зона (пустой слот) и лишняя запись сервера красятся", () => {
  const { m, rid } = etalonModel();
  setCapFinish(m, rid, "cap_wet", { thicknessMm: 80 });
  // серверная копия с прежней стяжкой против модели, где запись снята (последняя)
  const gotStale = structuredClone(roomsOf(m));
  removeCapFinish(m, rid);
  const expEmpty = structuredClone(roomsOf(m));
  const resStale = finishCompare(expEmpty, gotStale, m.walls, m.walls, "save");
  assert.ok(
    resStale.problems.some((p) => p.includes("лишняя запись стяжки")),
    `серверная копия с прежней стяжкой красится: ${JSON.stringify(resStale.problems)}`,
  );
  // обратная сторона: запись снята на сервере (пустой слот) — потеря
  const expLive = structuredClone(gotStale);
  const gotEmpty = structuredClone(expEmpty);
  const resLost = finishCompare(expLive, gotEmpty, m.walls, m.walls, "save");
  assert.ok(
    resLost.problems.some((p) => p.includes("потеряна стяжка")),
    `пустой слот на сервере красится: ${JSON.stringify(resLost.problems)}`,
  );
  // идентичные модели — 0 проблем
  assert.equal(finishCompare(expLive, structuredClone(gotStale), m.walls, m.walls, "save").problems.length, 0);
});

test("497 №4: normalize — легальное разбиение зоны на части с тем же материалом в своих областях не красится; чужой материал в области зоны — красится", () => {
  const { m, rid } = etalonModel();
  setCapFinish(m, rid, "cap_wet", { thicknessMm: 80 });
  const exp = structuredClone(roomsOf(m));
  const live = (roomsOf(m)[rid]!["caps"] as Array<Record<string, unknown>>)[0] as Record<string, unknown>;
  // штатное зонирование: запись разрезана делителем на две части той же сигнатуры
  const split = structuredClone(roomsOf(m));
  (split[rid] as Record<string, unknown>)["caps"] = [
    { ...structuredClone(live), polygon: structuredClone(RIGHT_HALF), id: "_cappart1" },
    { ...structuredClone(live), polygon: structuredClone(LEFT_HALF), id: "_cappart2" },
  ];
  const resSplit = finishCompare(exp, split, m.walls, m.walls, "normalize");
  assert.equal(
    resSplit.problems.some((p) => p.includes("стяжка")), false,
    `зонирование не красится: ${JSON.stringify(resSplit.problems)}`,
  );
  // в области зоны оказался чужой материал (часть перекрашена в cap_dry)
  const foreign = structuredClone(roomsOf(m));
  (foreign[rid] as Record<string, unknown>)["caps"] = [
    { ...structuredClone(live), polygon: structuredClone(RIGHT_HALF), id: "_cappart1" },
    { ...structuredClone(live), polygon: structuredClone(LEFT_HALF), id: "_cappart2", type: "cap_dry" },
  ];
  const resForeign = finishCompare(exp, foreign, m.walls, m.walls, "normalize");
  assert.ok(
    resForeign.problems.some((p) => p.includes("стяжка")),
    `чужой материал в области зоны красится: ${JSON.stringify(resForeign.problems)}`,
  );
});

// ---------- PRO-гейт и полный путь MCP ----------

async function start(options: ConstructorParameters<typeof ServerContext>[0] = {}): Promise<{ client: Client; close: () => Promise<void> }> {
  const ctx = new ServerContext({
    offlineFixture: join(ROOT, "tests/fixtures/anon-rect-4000x3000.json"),
    offlineAnon: false,
    ...options,
  });
  const server = buildServer(ctx);
  const client = new Client({ name: "495-cap", version: "0.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
  return { client, close: () => client.close() };
}

function parsed(r: unknown): Record<string, unknown> {
  const content = (r as { content?: { type: string; text?: string }[] }).content;
  const first = content?.find((c) => "text" in c);
  assert.ok(first && typeof first.text === "string", "ответ без text content");
  return JSON.parse(first.text) as Record<string, unknown>;
}

test("495: PRO-гейт — все 4 вида стяжки на free (анонимный проект) отказывают, снятие не гейтится", async () => {
  const { client, close } = await start({ offlineTariff: "free" });
  try {
    const rooms = parsed(await client.callTool({ name: "model_get", arguments: {} })) as { rooms: { id: string }[] };
    const room = rooms["rooms"]![0]!.id;
    for (const kind of CAP_KINDS) {
      const res = await client.callTool({ name: "floor_cap_set", arguments: { room_id: room, kind } });
      const payload = parsed(res);
      assert.equal(payload["code"], "NOT_AVAILABLE_ON_TARIFF", `${kind}: гейт на free`);
      assert.equal((payload["details"] as Record<string, unknown>)["tool"], "floor_cap_set");
      assert.equal((payload["details"] as Record<string, unknown>)["key"], kind);
    }
    const rm = await client.callTool({ name: "floor_cap_remove", arguments: { room_id: room } });
    assert.ok(!JSON.stringify(parsed(rm)).includes("NOT_AVAILABLE_ON_TARIFF"), "remove не за гейтом (ластик не is_pro)");
  } finally {
    await close();
  }
});

test("495: полный путь на pro — floor_cap_set создаёт запись, model_get/finish_get показывают стяжку, remove снимает; already без мутации", async () => {
  const { client, close } = await start({ offlineTariff: "pro" });
  try {
    const rooms = parsed(await client.callTool({ name: "model_get", arguments: {} })) as { rooms: { id: string }[] };
    const room = rooms["rooms"]![0]!.id;
    const set1 = parsed(await client.callTool({ name: "floor_cap_set", arguments: { room_id: room, kind: "cap_wet" } })) as { zone: number; already?: boolean };
    assert.equal(set1["zone"], 1);
    // та же (единственная) зона: смена kind с толщиной — запись заменяется на месте
    const set2 = parsed(await client.callTool({ name: "floor_cap_set", arguments: { room_id: room, kind: "cap_halfwet", thickness_mm: 65 } }));
    assert.equal(set2["already"], undefined);
    // компактный model_get
    const after = parsed(await client.callTool({ name: "model_get", arguments: {} })) as { rooms: Array<{ id: string; caps?: Array<{ kind: string; thickness_mm: number; finish: boolean }> }> };
    const shown = after["rooms"]!.find((r) => r.id === room)!;
    assert.deepEqual(shown.caps, [{ zone: 1, kind: "cap_halfwet", thickness_mm: 65, finish: false }]);
    // finish_get
    const fg = parsed(await client.callTool({ name: "finish_get", arguments: { room_id: room } })) as unknown;
    const rec = (fg as unknown[]).find((x) => (x as { id?: string })["id"] === room) as { caps?: Array<Record<string, unknown>> };
    assert.ok(rec.caps && rec.caps.length === 1, `finish_get caps: ${JSON.stringify(rec.caps ?? null)}`);
    assert.deepEqual(rec.caps![0], { zone: 1, kind: "cap_halfwet", thickness_mm: 65, finish: false });
    // повторный вызов тем же kind без thickness — already, модель не менялась
    const again = parsed(await client.callTool({ name: "floor_cap_set", arguments: { room_id: room, kind: "cap_halfwet" } })) as { already?: boolean };
    assert.equal(again["already"], true);
    const afterAgain = parsed(await client.callTool({ name: "model_get", arguments: {} })) as { rooms: Array<{ id: string; caps?: Array<{ kind: string; thickness_mm: number }> }> };
    assert.deepEqual(afterAgain["rooms"]!.find((r) => r.id === room)!.caps, [{ zone: 1, kind: "cap_halfwet", thickness_mm: 65, finish: false }]);
    // снятие всех зон
    const rm = parsed(await client.callTool({ name: "floor_cap_remove", arguments: { room_id: room } })) as { removed: number };
    assert.equal(rm["removed"], 1);
    const empty = parsed(await client.callTool({ name: "model_get", arguments: {} })) as { rooms: Array<{ id: string; caps?: unknown }> };
    assert.equal(empty["rooms"]!.find((r) => r.id === room)!.caps, undefined, "модель без записей — caps не выводится");
  } finally {
    await close();
  }
});

// ---------- перепланировка: потери стяжки — как у пола/потолка ----------

test("495: finishCompare — исчезновение комнаты со стяжкой — потеря с кодом cap; hint называет floor_cap_remove; реестр", () => {
  const m = corridorModel();
  const rid = firstRoomId(m);
  setCapFinish(m, rid, "cap_wet", { thicknessMm: 80 });
  const exp = structuredClone(roomsOf(m));
  const got = structuredClone(roomsOf(m));
  delete got[rid];
  const res = finishCompare(exp, got, m.walls, m.walls, "normalize");
  assert.ok(res.problems.some((p) => p.includes("потеряна стяжка")), `стяжка в потерях: ${JSON.stringify(res.problems)}`);
  const kinds = new Set(res.losses.map((l) => l.kind));
  assert.ok(kinds.has("cap"), "код вида — cap");
  const hint = finishLossHint(res.losses);
  assert.ok(hint.includes("floor_cap_remove"), `hint: ${hint}`);
  assert.ok(FINISH_LOSS_REGISTRY.some((r) => r.kind === "cap" && r.tool === "floor_cap_remove"));
});

test("495: finishCompare — смена толщины/вида стяжки красится, зонирование (дополнительные записи той же сигнатуры) — нет", () => {
  const m = corridorModel();
  const rid = firstRoomId(m);
  setCapFinish(m, rid, "cap_wet", { thicknessMm: 80 });
  const exp = structuredClone(roomsOf(m));
  // штатное зонирование: запись разрезана на две с той же сигнатурой — не потеря
  const gotSame = structuredClone(roomsOf(m));
  const roomSame = gotSame[rid]!;
  const live = (roomSame["caps"] as Array<Record<string, unknown>>)[0]! as Record<string, unknown>;
  roomSame["caps"] = [live, { ...(live as Record<string, unknown>), id: "_capsplit" }];
  const resSame = finishCompare(exp, gotSame, m.walls, m.walls, "normalize");
  assert.ok(!resSame.problems.some((p) => p.includes("стяжка")), `зонирование не красится: ${JSON.stringify(resSame.problems)}`);
  // потеря одной из двух РАЗНЫХ зон — красится (вторая зона создана делителем)
  const room = roomsOf(m)[rid]!;
  const caps0 = room["caps"] as Array<Record<string, unknown>>;
  room["caps"] = [...caps0, { exist: false, polygon: caps0[0]!["polygon"] }];
  setCapFinish(m, rid, "cap_dry", { zone: 2 });
  const exp2 = structuredClone(roomsOf(m));
  const got2 = structuredClone(roomsOf(m));
  const caps2 = got2[rid]!["caps"] as Array<Record<string, unknown>>;
  caps2.splice(1, 1);
  const res2 = finishCompare(exp2, got2, m.walls, m.walls, "normalize");
  assert.ok(res2.problems.some((p) => p.includes("потеряна стяжка")), `потеря зоны: ${JSON.stringify(res2.problems)}`);
});

// ---------- компакт и album_check ----------

test("495: compactModel — caps по комнатам; без записей поле не выводится; album_check — лист «Стяжка» применим", () => {
  const m = corridorModel();
  const rid = firstRoomId(m);
  const cm0 = compactModel(m, []);
  assert.equal(cm0.rooms.every((r) => r.caps === undefined), true, "без записей caps нет");
  setCapFinish(m, rid, "cap_halfwet", { thicknessMm: 45 });
  const cm = compactModel(m, []);
  const room = cm.rooms.find((r) => r.id === "R1")!;
  assert.deepEqual(room.caps, [{ zone: 1, kind: "cap_halfwet", thickness_mm: 45, finish: false }]);
  const rows = sheetChecklist(cm).filter((r) => r.key === "floor_cap");
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.applicable, "yes");
  assert.match(rows[0]!.basis, /помещения со стяжкой: 1/);
  // без записей и без делителей — лист не применим
  const m2 = corridorModel();
  const rows2 = sheetChecklist(compactModel(m2, [])).filter((r) => r.key === "floor_cap");
  assert.equal(rows2[0]!.applicable, "no");
});
