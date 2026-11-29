// Этап 450: штукатурка и изоляция стен и потолков (листы «Штукатурка»/«Изоляция»)
// — room_plaster_apply/remove, room_isolation_apply/remove.
// Формат записей — эталон живого клика tests/fixtures/ui-ref-plaster-visual.json
// (430d: DecorLineBase.serialize — plasters[i] = {exist, parts}); потолок —
// PlasterCeiling.serialize (plasters_ceilings[e] = {exist, id, type, pc, polygon}).
// Эксперимент шага 1 (этап 450, отчёт .orca-reports/450-plaster-isolation.md):
// запись в рабочей модели MCP переживает normalize редактора и project_save.
// Покрыто: формат по эталону, PRO-гейт (free/pro), отказы, remove, потери при
// перепланировке (finishCompare/finishLossHint — как у отделки стен), компактный
// model_get, умолчание экспорта (листы plaster/isolation).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Model, Point } from "../../src/model/types.ts";
import {
  applyPlaster, removePlaster, applyIsolation, removeIsolation,
  PLASTER_KINDS, ISOLATION_KINDS,
} from "../../src/model/plaster.ts";
import { finishCompare, finishLossHint, FINISH_LOSS_REGISTRY } from "../../src/model/finish.ts";
import { compactModel } from "../../src/model/compact.ts";
import { buildServer } from "../../src/server.ts";
import { ServerContext } from "../../src/server/context.ts";
import { McpError } from "../../src/errors.ts";
import { exportEditorPdf } from "../../src/export.ts";
import { makeFakePage } from "./helpers/fake-printer-page.ts";
import { Workspace, type WorkspaceDeps, type EditorLike } from "../../src/workspace.ts";
import { deleteWall } from "../../src/model/walls.ts";
import type { LoadedModel } from "../../src/api.ts";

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

function firstWallOf(m: Model): string {
  const room = roomsOf(m)[firstRoomId(m)]!;
  const pid = (room["edges"] as Array<{ pid?: string }> | undefined)?.find((e) => e.pid)?.pid;
  assert.ok(pid, "у комнаты есть ребро с pid");
  return pid!;
}

const PLASTER_REF = JSON.parse(readFileSync(join(ROOT, "tests/fixtures/ui-ref-plaster-visual.json"), "utf8")) as {
  record_format: { live_entry: Record<string, unknown>; skeleton_entry: Record<string, unknown> };
  tool: string;
};

// ---------- формат записи по эталону 430d ----------

test("450: эталон живого клика — запись инструмента совпадает с формой DecorLineBase (line/line_wall/distance), сверка в обе стороны", () => {
  const live = PLASTER_REF.record_format.live_entry as {
    exist: unknown;
    parts: Record<string, { type: string; layer: number; line: { p1: Point; p2: Point }; line_wall: { p1: Point; p2: Point }; distance: number }>;
  };
  const part = Object.values(live.parts)[0]!;
  // комната-эталон: ребро 0 = линия живой части (x=100, y 50.3→364.1, длина 313.8;
  // координаты части — после штатного округления редактора 0.01 см)
  const polygon = [
    { x: 100, y: 50.3 }, { x: 250, y: 50.3 }, { x: 250, y: 364.1 }, { x: 100, y: 364.1 },
  ];
  const edges = [
    { pid: "w1", p1: { x: 100, y: 50.3 }, p2: { x: 100, y: 364.1 } },
    { pid: "w2", p1: { x: 100, y: 364.1 }, p2: { x: 250, y: 364.1 } },
    { pid: "w3", p1: { x: 250, y: 364.1 }, p2: { x: 250, y: 50.299 } },
    { pid: "w4", p1: { x: 250, y: 50.299 }, p2: { x: 100, y: 50.299 } },
  ];
  const walls = Object.fromEntries(edges.map((e, i) => [`w${i + 1}`, { id: `w${i + 1}`, p1: e.p1, p2: e.p2, depth: 10 }]));
  const m = { walls, rooms2: { r1: { polygon, edges } } } as unknown as Model;
  const res = applyPlaster(m, "r1", { scope: "wall", wallId: "w1", kind: "plaster_visual" });
  assert.equal(res.parts, 1);
  const room = (m.rooms2 as Record<string, Record<string, unknown>>)["r1"]!;
  const entry = (room["plasters"] as Array<Record<string, unknown>>)[0]! as { exist: unknown; parts: Record<string, Record<string, unknown>> };
  assert.equal(entry.exist, true);
  const gotPart = Object.values(entry.parts)[0]!;
  // состав полей части — как у живого клика (DecorLineBase.serialize)
  assert.deepEqual(Object.keys(gotPart).sort(), Object.keys(part).sort());
  assert.equal(gotPart["type"], "plaster_visual");
  assert.equal(gotPart["layer"], 1);
  // линия части = линия ребра (как клик на ребро); координаты — допуск 0.01 см
  // (штатное округление редактора; в эталоне клика 50.299, у ребра 50.3)
  const near = (a: unknown, b: unknown): boolean => {
    const l1 = a as { p1: Point; p2: Point }, l2 = b as { p1: Point; p2: Point };
    const d = (p: Point, q: Point): number => Math.abs(p.x - q.x) + Math.abs(p.y - q.y);
    return Math.max(d(l1.p1, l2.p1), d(l1.p2, l2.p2)) <= 0.01;
  };
  assert.ok(near(gotPart["line"], part.line), "линия части = линия ребра");
  assert.ok(near(gotPart["line_wall"], part.line_wall), "опорное ребро = линия ребра");
  assert.equal(gotPart["distance"], part.distance);
  // сверка в обе стороны: ожидание = эталонная запись (id части — подсказка), факт = запись инструмента
  const etalonRooms = { r1: { polygon, edges, plasters: [live] } };
  const gotRooms = { r1: room };
  assert.deepEqual(finishCompare(etalonRooms, gotRooms, walls, walls, "save").problems, [], "эталон → запись");
  assert.deepEqual(finishCompare(gotRooms, etalonRooms, walls, walls, "save").problems, [], "запись → эталон");
});

test("450: скелет {exist:false} — заглушки редактора не являются пользовательскими данными (сверка их не ловит)", () => {
  const skeleton = PLASTER_REF.record_format.skeleton_entry;
  assert.deepEqual(skeleton, { exist: false });
  const rooms = { r1: { polygon: [{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 100 }, { x: 0, y: 100 }], edges: [], plasters: [skeleton] } };
  assert.deepEqual(
    finishCompare(rooms, { r1: { polygon: (rooms["r1"]!["polygon"] as Point[]) } }, undefined, undefined, "save").problems,
    [],
  );
});

// ---------- apply: scope-правила и отказы ----------

test("450: apply scope=room — части на всех рёбрах; scope=wall — сторона стены; контейнеры независимы", () => {
  const m = corridorModel();
  const rid = firstRoomId(m);
  const res = applyPlaster(m, rid, { scope: "room", kind: "plaster_full" });
  const room = roomsOf(m)[rid]!;
  const edges = room["edges"] as Array<{ pid?: string }>;
  const plasters = room["plasters"] as Array<Record<string, unknown>>;
  assert.equal(res.parts, plasters.filter((e) => e["exist"] === true).length, "части на всех рёбрах");
  assert.equal(plasters.length, edges.length, "массив параллелен рёбрам");
  const wall1 = edges[0]!.pid!;
  const res2 = applyIsolation(m, rid, { scope: "wall", wallId: wall1, kind: "isolation_cotton" });
  assert.ok(res2.parts >= 1);
  const isol = (room["isolations"] as Array<Record<string, unknown>>)[0]!;
  assert.equal(isol["exist"], true);
  const part = Object.values(isol["parts"] as Record<string, Record<string, unknown>>)[0]!;
  assert.equal(part["type"], "isolation_cotton");
  assert.equal((plasters[0] as Record<string, unknown>)["exist"], true, "штукатурка не тронута изоляцией");
});

test("450: отказы — неизвестная комната/стена, неизвестный kind, чужой kind, layer вне 1..2; модель не меняется", () => {
  const m = corridorModel();
  const rid = firstRoomId(m);
  const before = structuredClone(roomsOf(m));
  const wall1 = firstWallOf(m);
  const bad = (fn: () => unknown, code: string, note: string): void =>
    assert.throws(fn, (e: unknown) => e instanceof McpError && e.code === code, note);
  bad(() => applyPlaster(m, "R999", { scope: "room", kind: "plaster_full" }), "NOT_FOUND", "нет комнаты");
  bad(() => applyPlaster(m, rid, { scope: "room", kind: "nope" }), "INVALID_ARGUMENT", "неизвестный kind");
  bad(() => applyIsolation(m, rid, { scope: "room", kind: "plaster_visual" }), "INVALID_ARGUMENT", "plaster-ключ в изоляции");
  bad(() => applyPlaster(m, rid, { scope: "wall", kind: "plaster_visual" }), "INVALID_ARGUMENT", "scope=wall без wall_id");
  bad(() => applyPlaster(m, rid, { scope: "wall", wallId: "W999", kind: "plaster_visual" }), "INVALID_ARGUMENT", "нет стены");
  bad(() => applyPlaster(m, rid, { scope: "wall", wallId: wall1, kind: "plaster_visual_ceiling" }), "INVALID_ARGUMENT", "потолочная на стену");
  bad(() => applyPlaster(m, rid, { scope: "room", kind: "plaster_full", layer: 3 }), "INVALID_ARGUMENT", "layer");
  bad(() => removeIsolation(m, rid, { scope: "room" }), "INVALID_ARGUMENT", "снимать нечего");
  assert.deepEqual(roomsOf(m), before, "модель не изменилась при отказах (атомарность)");
});

// ---------- потолочные записи ----------

test("450: потолочная штукатурка — plasters_ceilings[0] в форме PlasterCeiling.serialize; снятие — форма ластика", () => {
  const m = corridorModel();
  const rid = firstRoomId(m);
  const room = roomsOf(m)[rid]!;
  const res = applyPlaster(m, rid, { scope: "room", kind: "plaster_full_ceiling" });
  assert.equal(res.parts, 1);
  const pc = (room["plasters_ceilings"] as Array<Record<string, unknown>>)[0]!;
  assert.equal(pc["exist"], true);
  assert.equal(pc["type"], "plaster_full_ceiling");
  assert.ok(typeof pc["id"] === "string");
  assert.ok(Array.isArray(pc["polygon"]), "полигон комнаты в записи (PlasterCeiling.serialize)");
  const rm = removePlaster(m, rid, { scope: "room" });
  assert.equal(rm.parts, 1);
  const after = (room["plasters_ceilings"] as Array<Record<string, unknown>>)[0]!;
  assert.equal(after["exist"], false);
  assert.equal(after["type"], undefined, "снятие — PlasterCeiling.delete: {polygon, exist:false}");
});

// ---------- remove ----------

test("450: remove (находка пробы 450-1) — scope=room снимает и настенные записи, и потолочную одним вызовом", () => {
  const m = corridorModel();
  const rid = firstRoomId(m);
  applyPlaster(m, rid, { scope: "wall", wallId: firstWallOf(m), kind: "plaster_visual" });
  applyPlaster(m, rid, { scope: "room", kind: "plaster_full_ceiling" });
  const room = roomsOf(m)[rid]!;
  const rm = removePlaster(m, rid, { scope: "room" });
  assert.equal(rm.parts, 2, "сняты и стена, и потолок");
  assert.ok((room["plasters"] as Array<Record<string, unknown>>).every((e) => e["exist"] === false));
  assert.ok((room["plasters_ceilings"] as Array<Record<string, unknown>>).every((e) => e["exist"] === false), "потолочная запись снята — иначе она остаётся живой на сервере");
  assert.throws(() => removePlaster(m, rid, { scope: "room" }), (e: unknown) => e instanceof McpError && e.code === "INVALID_ARGUMENT");
});

test("450: remove — layer-only снятие сохраняет другие слои; scope=wall снимает только свою стену; повторное — отказ", () => {  const m = corridorModel();
  const rid = firstRoomId(m);
  applyPlaster(m, rid, { scope: "room", kind: "plaster_visual", layer: 1 });
  applyPlaster(m, rid, { scope: "room", kind: "plaster_full", layer: 2 });
  const room = roomsOf(m)[rid]!;
  const rm = removePlaster(m, rid, { scope: "room", layer: 1 });
  assert.ok(rm.parts >= 1);
  for (const entry of room["plasters"] as Array<Record<string, unknown>>) {
    const types = Object.values((entry["parts"] ?? {}) as Record<string, Record<string, unknown>>).map((p) => p["type"]);
    assert.ok(!types.includes("plaster_visual"), "слой 1 снят");
    if (entry["exist"] === true) assert.ok(types.includes("plaster_full"), "слой 2 сохранён");
  }
  removePlaster(m, rid, { scope: "room" });
  assert.ok((room["plasters"] as Array<Record<string, unknown>>).every((e) => e["exist"] === false), "снято всё — скелеты");
  assert.throws(() => removePlaster(m, rid, { scope: "room" }), (e: unknown) => e instanceof McpError && e.code === "INVALID_ARGUMENT", "повторное снятие — отказ");
  // scope=wall
  const m2 = corridorModel();
  const rid2 = firstRoomId(m2);
  const edges = roomsOf(m2)[rid2]!["edges"] as Array<{ pid?: string }>;
  applyIsolation(m2, rid2, { scope: "room", kind: "isolation_penoplex" });
  assert.equal(removeIsolation(m2, rid2, { scope: "wall", wallId: edges[0]!.pid! }).parts, 1);
  const isol = roomsOf(m2)[rid2]!["isolations"] as Array<Record<string, unknown>>;
  assert.equal(isol[0]!["exist"], false, "своя стена снята");
  assert.equal(isol[1]!["exist"], true, "другая стена не тронута");
});

// ---------- PRO-гейт (полный путь MCP) ----------

type ToolCallResult = { isError?: boolean; content?: { type: string; text?: string }[] };
const parsed = (r: unknown): Record<string, unknown> =>
  JSON.parse(((r as ToolCallResult).content ?? []).map((c) => ("text" in c ? c.text : "")).join("")) as Record<string, unknown>;

async function start(options: ConstructorParameters<typeof ServerContext>[0] = {}): Promise<{ client: Client; close: () => Promise<void> }> {
  const ctx = new ServerContext({
    offlineFixture: join(ROOT, "tests/fixtures/anon-rect-4000x3000.json"),
    offlineAnon: false,
    ...options,
  });
  const server = buildServer(ctx);
  const client = new Client({ name: "450-plaster", version: "0.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
  return { client, close: () => client.close() };
}

test("450: PRO-гейт — все 10 apply-ключей на free (анонимный проект) отказывают, снятие не гейтится", async () => {
  const { client, close } = await start({ offlineTariff: "free" });  try {
    const rooms = parsed(await client.callTool({ name: "model_get", arguments: {} })) as { rooms: { id: string }[] };
    const room = rooms["rooms"]![0]!.id;
    for (const kind of [...PLASTER_KINDS, ...ISOLATION_KINDS]) {
      const tool = kind.startsWith("plaster") ? "room_plaster_apply" : "room_isolation_apply";
      const res = await client.callTool({ name: tool, arguments: { room_id: room, kind, scope: "room" } });
      const payload = parsed(res);
      assert.equal(payload["code"], "NOT_AVAILABLE_ON_TARIFF", `${tool}/${kind}: гейт на free`);
      assert.equal((payload["details"] as Record<string, unknown>)["tool"], tool);
      assert.equal((payload["details"] as Record<string, unknown>)["key"], kind);
    }
    const rm = await client.callTool({ name: "room_plaster_remove", arguments: { room_id: room } });
    assert.ok(!JSON.stringify(parsed(rm)).includes("NOT_AVAILABLE_ON_TARIFF"), "remove не за гейтом (ластик не is_pro)");
  } finally {
    await close();
  }
});

test("450: на pro apply создаёт записи; компактный model_get показывает plasters/isolations; remove проходит", async () => {
  const { client, close } = await start({ offlineTariff: "pro" });
  try {
    // в офлайн-фикстуре комнаты из кеша без привязки рёбер к стенам (pid нет) —
    // apply scope=room; привязка scope=wall покрыта на модельном слое и в коридорной фикстуре
    const before = parsed(await client.callTool({ name: "model_get", arguments: {} })) as {
      rooms: { id: string }[];
      walls: { id: string }[];
    };
    const room = before["rooms"]![0]!;
    assert.ok(before["walls"]!.length >= 1, "в модели есть стены");
    const res = parsed(await client.callTool({ name: "room_plaster_apply", arguments: { room_id: room.id, kind: "plaster_visual", scope: "room" } }));
    assert.ok((res["parts"] as number) >= 1, `запись создана: ${JSON.stringify(res).slice(0, 200)}`);
    const res2 = parsed(await client.callTool({ name: "room_isolation_apply", arguments: { room_id: room.id, kind: "isolation_cotton", scope: "room" } }));
    assert.ok((res2["parts"] as number) >= 1);
    const after = parsed(await client.callTool({ name: "model_get", arguments: {} })) as { rooms: Array<{ id: string; plasters?: { walls?: { wall: string | null; type: string }[] }; isolations?: { walls?: { type: string }[] } }> };
    const shown = after["rooms"]!.find((r) => r.id === room.id)!;
    assert.ok(shown.plasters?.walls?.some((w) => w.type === "plaster_visual"), "model_get: plasters видны");
    assert.ok(shown.isolations?.walls?.some((w) => w.type === "isolation_cotton"), "model_get: isolations видны");
    const rm = parsed(await client.callTool({ name: "room_plaster_remove", arguments: { room_id: room.id } }));
    assert.ok(rm["parts"] !== undefined, "remove на pro проходит");
    const rm2 = parsed(await client.callTool({ name: "room_isolation_remove", arguments: { room_id: room.id } }));
    assert.ok(rm2["parts"] !== undefined);
  } finally {
    await close();
  }
});

// ---------- перепланировка: потери штукатурки/изоляции — как у отделки стен ----------

test("450: finishCompare — исчезновение комнаты со штукатуркой/изоляцией — потери с кодами plaster/isolation; hint называет инструменты снятия", () => {
  const m = corridorModel();
  const rid = firstRoomId(m);
  applyPlaster(m, rid, { scope: "room", kind: "plaster_visual" });
  applyIsolation(m, rid, { scope: "room", kind: "isolation_cotton" });
  const exp = structuredClone(roomsOf(m));
  const got = structuredClone(roomsOf(m));
  delete got[rid];
  const res = finishCompare(exp, got, m.walls, m.walls, "normalize");
  assert.ok(res.problems.some((p) => p.includes("потеряна штукатурка")), `штукатурка в потерях: ${JSON.stringify(res.problems)}`);
  assert.ok(res.problems.some((p) => p.includes("потеряна изоляция")), "изоляция в потерях");
  const kinds = new Set(res.losses.map((l) => l.kind));
  assert.ok(kinds.has("plaster") && kinds.has("isolation"), "коды видов — plaster и isolation");
  const hint = finishLossHint(res.losses);
  assert.ok(hint.includes("room_plaster_remove"), `hint: ${hint}`);
  assert.ok(hint.includes("room_isolation_remove"), `hint: ${hint}`);
  assert.ok(FINISH_LOSS_REGISTRY.some((r) => r.kind === "plaster" && r.tool === "room_plaster_remove"));
  assert.ok(FINISH_LOSS_REGISTRY.some((r) => r.kind === "isolation" && r.tool === "room_isolation_remove"));
});

test("450: полный путь — wall_delete при комнате со штукатуркой: отказ с подсказкой → подсказанный путь → wall_delete проходит", async () => {
  const m = corridorModel();
  const rid = Object.keys(roomsOf(m)).find((k) => ((roomsOf(m)[k]!["edges"] ?? []) as Array<{ pid?: string }>).some((e) => e.pid));
  assert.ok(rid, "в фикстуре есть комната со стенами");
  applyPlaster(m, rid!, { scope: "room", kind: "plaster_full" });
  const wallId = ((roomsOf(m)[rid!]!["edges"] ?? []) as Array<{ pid?: string }>)[0]!.pid!;
  const dropRooms = [rid!];
  const editor: EditorLike = {
    objectId: "123", planId: "1",
    async normalize(model) {
      const copy = structuredClone(model) as Record<string, unknown>;
      const rs = (copy["rooms2"] ?? {}) as Record<string, unknown>;
      for (const r of dropRooms) delete rs[r];
      return { model: copy, rooms: [], before: { walls: 0, holes: 0, items: 0 }, after: { walls: 0, holes: 0, items: 0 }, walls: [], errors: null };
    },
    async save() { return { ok: true, saveId: "s2", conflict: false }; },
    async renderPng() { return Buffer.from(""); },
    async compatInfo() { return { global_version: "769", planner_version: "3", bundles: [], object_id: "123", plan_id: "1", present: {} } as never; },
    async close() {},
  };
  const deps: WorkspaceDeps = {
    session: { cookies: [] },
    async loadModel(_s, _o, _p): Promise<LoadedModel> {
      return { object_id: "123", plan_id: "1", save_id: "s1", units: "cm", model: structuredClone(m) as unknown as Record<string, unknown> };
    },
    async openEditor() { return editor; },
  };
  const ws = new Workspace(deps);
  await ws.open("123", "1");
  // 1. wall_delete → отказ с подсказкой (штукатурка названа первой по порядку реестра)
  await assert.rejects(
    ws.applyWalls("wall_delete", (mm) => deleteWall(mm, wallId)),
    (e: unknown) => {
      const err = e as { code?: string; message?: string; details?: Record<string, unknown> };
      assert.equal(err.code, "INVALID_GEOMETRY");
      assert.match(err.message ?? "", /штукатурк/, `в отказе названа штукатурка: ${err.message}`);
      assert.match(err.message ?? "", /room_plaster_remove/, `в отказе шаг снятия: ${err.message}`);
      const mismatches = err.details?.["finish_mismatches"] as string[] | undefined;
      assert.ok(Array.isArray(mismatches) && mismatches.some((p) => p.includes(rid!)), `finish_mismatches: ${JSON.stringify(err.details)}`);
      return true;
    },
  );
  // 2. подсказанный путь: снять штукатурку
  ws.apply("room_plaster_remove", (mm) => removePlaster(mm, rid!, { scope: "room" }));
  // 3. wall_delete проходит
  const res = await ws.applyWalls("wall_delete", (mm) => deleteWall(mm, wallId));
  assert.ok(res, "wall_delete после снятия штукатурки проходит");
});

// ---------- компактный model_get ----------

test("450: compactModel — plasters/isolations с метками стен; без записей поля не выводятся", () => {
  const m = corridorModel();
  const compact0 = compactModel(m);
  const room0 = compact0.rooms[0] as unknown as { plasters?: unknown; isolations?: unknown };
  assert.equal(room0.plasters, undefined, "без записей поля нет");
  assert.equal(room0.isolations, undefined);
  const rid = firstRoomId(m);
  const edges = roomsOf(m)[rid]!["edges"] as Array<{ pid?: string }>;
  const w0 = edges[0]!.pid!;
  applyPlaster(m, rid, { scope: "wall", wallId: w0, kind: "plaster_visual" });
  applyPlaster(m, rid, { scope: "room", kind: "plaster_visual_ceiling" });
  applyIsolation(m, rid, { scope: "room", kind: "isolation_roll" });
  const compact = compactModel(m);
  const shown = compact.rooms[0] as unknown as {
    plasters?: { walls?: Array<{ wall: string | null; type: string }>; ceiling?: { type: string; zones: number } };
    isolations?: { walls?: Array<{ type: string }> };
  };
  assert.ok(shown.plasters, "plasters выводятся");
  assert.ok(shown.plasters!.walls!.some((w) => w.type === "plaster_visual" && w.wall !== null), "метка стены W<n> в выводе");
  assert.equal(shown.plasters!.ceiling!.type, "plaster_visual_ceiling");
  assert.ok(shown.isolations!.walls!.some((w) => w.type === "isolation_roll"));
});

// ---------- экспорт: листы plaster/isolation в умолчании ----------

test("450: экспорт PDF без sheets — эвристика редактора (getPlans_Current) включает plaster(20)/isolation(19), когда записи есть", async () => {
  // бандл 769, getPlans_Current: C.plasters[e].exist → план plaster.print=true;
  // C.isolations[e].exist / isolations_slopes.exist → isolation.print=true
  // (offsets 3600554/3600732). Фейковая страница эмулирует эвристику (editorPicks);
  // проверяем проводку умолчания в exportEditorPdf (номера передаются явно).
  const page = makeFakePage({ editorPicks: ["a", "plaster", "isolation"], walls: 2 });
  await exportEditorPdf(page, { timeoutMs: 5000 }, "1", { model: { items: {} } });
  const call = (page.__printer()["onLog"] as Record<string, unknown>[])[0]!;
  assert.deepEqual([...(call["checkedPages"] as number[])].sort(), [1, 19, 20], "номера листов a+isolation+plaster переданы явно");
});
