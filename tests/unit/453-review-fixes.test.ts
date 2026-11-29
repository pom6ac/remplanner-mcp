// Этап 453 — исправления находок ревью 452 (.orca-reports/452-review-plaster.md):
// №1 восстановление проб по журналу ID (чужая часть на соседней стене сохраняется),
// №3 сверка потерь учитывает plasters_ceilings/isolations_ceilings,
// №4 короткая запись {exist:true, name:"plaster_visual"} видна везде,
// №5 снятие потолка сохраняет polygon каждой зоны, №6 scope=wall — фильтр
// skip_materials как у scope=room, №7 wall_id при scope=room — отказ.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Model, Point } from "../../src/model/types.ts";
import {
  applyPlaster, removePlaster, applyIsolation, removeIsolation,
} from "../../src/model/plaster.ts";
import { finishCompare, finishLossHint } from "../../src/model/finish.ts";
import { compactModel } from "../../src/model/compact.ts";
import { McpError } from "../../src/errors.ts";
import {
  aliveIdsOf, captureOwn, ownRecordsAlive, restoreOwnByIds,
} from "../../scripts/probes/450-restore-own.ts";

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

const bad = (fn: () => unknown, code: string, note: string): void =>
  assert.throws(fn, (e: unknown) => e instanceof McpError && e.code === code, note);

const near = (a: unknown, b: unknown, tol = 0.01): boolean => {
  const l1 = a as { p1: Point; p2: Point }, l2 = b as { p1: Point; p2: Point };
  const d = (p: Point, q: Point): number => Math.abs(p.x - q.x) + Math.abs(p.y - q.y);
  return Math.max(d(l1.p1, l2.p1), d(l1.p2, l2.p2)) <= tol;
};

/** Полигоны совпадают с допуском 0.01 см (вершины попарно). */
const polyNear = (a: unknown, b: Point[]): boolean => {
  const arr = a as Point[];
  return Array.isArray(arr) && arr.length === b.length &&
    arr.every((p, i) => Math.abs(p.x - b[i]!.x) <= 0.01 && Math.abs(p.y - b[i]!.y) <= 0.01);
};

// ---------- №1: восстановление проб по журналу ID ----------

test("453 №1: restore по журналу ID — чужая часть на соседней стене и чужая потолочная зона сохраняются, повторное восстановление холостое", () => {
  const m = corridorModel();
  const rid = firstRoomId(m);
  const room = roomsOf(m)[rid]!;
  const edges = room["edges"] as Array<{ pid?: string }>;
  const wallA = edges[0]!.pid!;
  const otherIdx = 1;
  // чужие записи ДО пробы: часть штукатурки (слой 2) и изоляции на соседней стене,
  // чужая потолочная зона
  const foreignPart = (id: string, type: string, layer: number): Record<string, unknown> => ({
    id, type, layer,
    line: { p1: { x: 0, y: 0 }, p2: { x: 10, y: 0 } },
    line_wall: { p1: { x: 0, y: 0 }, p2: { x: 10, y: 0 } },
    distance: 10,
  });
  room["plasters"] = [{ exist: false }, { exist: true, parts: { _foreign1: foreignPart("_foreign1", "plaster_full", 2) } }];
  room["isolations"] = [{ exist: false }, { exist: true, parts: { _foreign2: foreignPart("_foreign2", "isolation_cotton", 1) } }];
  const foreignZone = { exist: true, id: "_pcforeign", type: "plaster_visual_ceiling", polygon: room["polygon"] };
  room["plasters_ceilings"] = [structuredClone(foreignZone)];

  const beforePl = aliveIdsOf(m, rid, "plasters");
  const beforeIs = aliveIdsOf(m, rid, "isolations");
  assert.ok(beforePl.get(otherIdx)?.includes("_foreign1"), "чужая часть видна в снимке до пробы");
  // проба: apply только на свою стену
  applyPlaster(m, rid, { scope: "wall", wallId: wallA, kind: "plaster_visual" });
  applyIsolation(m, rid, { scope: "wall", wallId: wallA, kind: "isolation_cotton" });
  const own = [
    ...captureOwn(beforePl, aliveIdsOf(m, rid, "plasters"), "plasters"),
    ...captureOwn(beforeIs, aliveIdsOf(m, rid, "isolations"), "isolations"),
  ];
  assert.equal(own.length, 2, "журнал: по слоту на контейнер (целевые рёбра)");
  assert.ok(own.every((r) => r.index === 0), "журнал указывает целевые слоты, не слоты чужих частей");
  assert.ok(ownRecordsAlive(m, rid, own), "свои записи живы до восстановления");
  // восстановление по журналу
  const touched = restoreOwnByIds(m, rid, own);
  assert.equal(touched, 2);
  assert.ok(!ownRecordsAlive(m, rid, own), "свои записи сняты по журналу ID");
  // чужая часть на соседней стене сохранена ДОСЛОВНО (ни слот, ни parts не тронуты)
  const pl = room["plasters"] as Array<Record<string, unknown>>;
  const is = room["isolations"] as Array<Record<string, unknown>>;
  assert.deepEqual(pl[otherIdx], { exist: true, parts: { _foreign1: foreignPart("_foreign1", "plaster_full", 2) } });
  assert.deepEqual(is[otherIdx]!["parts"], { _foreign2: foreignPart("_foreign2", "isolation_cotton", 1) });
  // чужая потолочная зона не тронута (её ID нет в журнале)
  const pc = room["plasters_ceilings"] as Array<Record<string, unknown>>;
  assert.deepEqual(pc[0], foreignZone);
  // чужой ID в журнале — слот не трогается
  assert.equal(restoreOwnByIds(m, rid, [{ key: "plasters_ceilings", index: 0, ids: ["_nope"] }]), 0);
  // повторное восстановление холостое
  assert.equal(restoreOwnByIds(m, rid, own), 0, "повторное восстановление холостое");
});

test("453 №1: restore потолочной зоны — {exist:false} с её собственным polygon; короткая запись снимается по маркеру name", () => {
  const m = corridorModel();
  const rid = firstRoomId(m);
  const room = roomsOf(m)[rid]!;
  const zonePoly = (room["polygon"] as Point[]).slice(0, 3);
  room["plasters_ceilings"] = [{ exist: true, id: "_own1", type: "plaster_full_ceiling", polygon: zonePoly }];
  // короткая запись {exist:true, name} —Alive по маркеру
  const edges = room["edges"] as Array<{ pid?: string }>;
  room["plasters"] = [{ exist: true, name: "plaster_visual" }];
  const beforePc = aliveIdsOf(m, rid, "plasters_ceilings");
  const beforePl = aliveIdsOf(m, rid, "plasters");
  assert.ok(beforePc.get(0)?.includes("_own1"));
  assert.ok(beforePl.get(0)?.[0] === "name:plaster_visual", "короткая запись в снимке по маркеру name");
  // восстановление по журнал ID (записи инъекции известны заранее — как в пробе)
  const touched = restoreOwnByIds(m, rid, [
    { key: "plasters_ceilings", index: 0, ids: ["_own1"] },
    { key: "plasters", index: 0, ids: ["name:plaster_visual"] },
  ]);
  assert.equal(touched, 2);
  const pc = room["plasters_ceilings"] as Array<Record<string, unknown>>;
  assert.equal(pc[0]!["exist"], false);
  assert.deepEqual(pc[0]!["polygon"], zonePoly, "полигон зоны сохранён (PlasterCeiling.delete)");
  const pl = room["plasters"] as Array<Record<string, unknown>>;
  assert.deepEqual(pl[0], { exist: false }, "короткая запись снята целиком");
  // живость по журналу после снятия — false
  assert.ok(!ownRecordsAlive(m, rid, [{ key: "plasters_ceilings", index: 0, ids: ["_own1"] }]));
});

// ---------- №3: потери потолочных записей в сверке ----------

test("453 №3: удаление только plasters_ceilings — потеря потолочной штукатурки (normalize и save), hint называет room_plaster_remove", () => {
  const m = corridorModel();
  const rid = firstRoomId(m);
  applyPlaster(m, rid, { scope: "wall", wallId: firstWallOf(m), kind: "plaster_visual" });
  applyPlaster(m, rid, { scope: "room", kind: "plaster_full_ceiling" });
  const exp = structuredClone(roomsOf(m));
  // контроль: идентичные модели — расхождений нет
  assert.deepEqual(finishCompare(exp, structuredClone(exp), m.walls, m.walls, "save").problems, []);
  const got = structuredClone(roomsOf(m));
  delete got[rid]!["plasters_ceilings"];
  for (const mode of ["normalize", "save"] as const) {
    const res = finishCompare(exp, got, m.walls, m.walls, mode);
    assert.ok(res.problems.some((p) => p.includes("потолочная штукатурка")), `${mode}: problem о потолочной штукатурке: ${JSON.stringify(res.problems)}`);
    assert.ok(res.losses.some((l) => l.kind === "plaster" && l.text.includes("потолочная штукатурка")), `${mode}: код вида plaster`);
  }
  const hint = finishLossHint(finishCompare(exp, got, m.walls, m.walls, "save").losses);
  assert.ok(hint.includes("room_plaster_remove"), `hint: ${hint}`);
});

test("453 №3: удаление только isolations_ceilings — потеря потолочной изоляции с кодом isolation", () => {
  const m = corridorModel();
  const rid = firstRoomId(m);
  const room = roomsOf(m)[rid]!;
  // потолочной изоляции среди apply-ключей нет, но редактор хранит isolations_ceilings —
  // сверка обязана видеть и этот контейнер
  room["isolations_ceilings"] = [{ exist: true, id: "_ic1", type: "isolation_membrane", polygon: room["polygon"] }];
  const exp = structuredClone(roomsOf(m));
  const got = structuredClone(roomsOf(m));
  delete got[rid]!["isolations_ceilings"];
  const res = finishCompare(exp, got, m.walls, m.walls, "save");
  assert.ok(res.problems.some((p) => p.includes("потолочная изоляция")), JSON.stringify(res.problems));
  assert.ok(res.losses.some((l) => l.kind === "isolation" && l.text.includes("потолочная изоляция")));
});

test("453 №3: геометрия и принадлежность зон — другая площадь/число живых зон расхождение, та же — норма", () => {
  const poly = [{ x: 0, y: 0 }, { x: 200, y: 0 }, { x: 200, y: 100 }, { x: 0, y: 100 }];
  const zone = (id: string, p: Point[]): Record<string, unknown> => ({ exist: true, id, type: "plaster_full_ceiling", polygon: p });
  const expRoom = { polygon: poly, plasters_ceilings: [zone("_z1", [poly[0]!, poly[1]!, { x: 100, y: 50 }])] };
  // та же зона — норма
  assert.deepEqual(
    finishCompare({ r1: structuredClone(expRoom) }, { r1: structuredClone(expRoom) }, undefined, undefined, "save").problems,
    [],
  );
  // зона сменила полигон (площадь другая) — потеря
  const gotRoom = structuredClone(expRoom);
  (gotRoom["plasters_ceilings"] as Array<Record<string, unknown>>)[0] = zone("_z1", [poly[0]!, { x: 200, y: 0 }, { x: 200, y: 100 }]);
  const res = finishCompare({ r1: structuredClone(expRoom) }, { r1: gotRoom }, undefined, undefined, "save");
  assert.ok(res.problems.some((p) => p.includes("потолочная штукатурка")), JSON.stringify(res.problems));
  // вторая живая зона исчезла (число зон) — потеря
  const exp2 = structuredClone(expRoom);
  (exp2["plasters_ceilings"] as Array<Record<string, unknown>>).push(zone("_z2", [poly[0]!, { x: 200, y: 0 }, { x: 200, y: 100 }]));
  const res2 = finishCompare({ r1: exp2 }, { r1: structuredClone(expRoom) }, undefined, undefined, "save");
  assert.ok(res2.problems.some((p) => p.includes("потолочная штукатурка")), JSON.stringify(res2.problems));
});

test("453 №3: split — запись переживает разрез в одной из частей; ни в одной — потеря", () => {
  const big = [{ x: 0, y: 0 }, { x: 200, y: 0 }, { x: 200, y: 100 }, { x: 0, y: 100 }];
  const left = [{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 100 }, { x: 0, y: 100 }];
  const right = [{ x: 100, y: 0 }, { x: 200, y: 0 }, { x: 200, y: 100 }, { x: 100, y: 100 }];
  const expRoom = { polygon: big, plasters_ceilings: [{ exist: true, id: "_z1", type: "plaster_full_ceiling", polygon: big }] };
  const partWith = { polygon: left, plasters_ceilings: [{ exist: true, id: "_z2", type: "plaster_full_ceiling", polygon: left }] };
  const partWithout = { polygon: right };
  const survived = finishCompare({ r1: expRoom }, { a: partWith, b: partWithout }, undefined, undefined, "normalize");
  assert.ok(!survived.problems.some((p) => p.includes("потолочная штукатурка")), JSON.stringify(survived.problems));
  const lost = finishCompare({ r1: expRoom }, { a: structuredClone(partWithout), b: structuredClone(partWithout) }, undefined, undefined, "normalize");
  assert.ok(lost.problems.some((p) => p.includes("потолочная штукатурка") && p.includes("split")), JSON.stringify(lost.problems));
});

test("453 №3: merge — потолочная штукатурка не сверяется, предупреждение finish_topology_changed (без problem)", () => {
  const r1 = { polygon: [{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 100 }, { x: 0, y: 100 }], plasters_ceilings: [{ exist: true, id: "_z1", type: "plaster_full_ceiling", polygon: [{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 100 }] }] };
  const r2 = { polygon: [{ x: 100, y: 0 }, { x: 200, y: 0 }, { x: 200, y: 100 }, { x: 100, y: 100 }] };
  const merged = { polygon: [{ x: 0, y: 0 }, { x: 200, y: 0 }, { x: 200, y: 100 }, { x: 0, y: 100 }] };
  const res = finishCompare({ r1, r2 }, { g1: merged }, undefined, undefined, "normalize");
  assert.ok(res.warnings.some((w) => w.includes("finish_topology_changed") && w.includes("потолочная штукатурка")), JSON.stringify(res.warnings));
  assert.ok(!res.problems.some((p) => p.includes("потолочная штукатурка")), JSON.stringify(res.problems));
});

// ---------- №4: короткая запись {exist:true, name} ----------

test("453 №4: короткая запись {exist:true, name} — compact model_get показывает часть слоя 1 на стене", () => {
  const m = corridorModel();
  const rid = firstRoomId(m);
  const room = roomsOf(m)[rid]!;
  const edges = room["edges"] as Array<{ pid?: string }>;
  room["plasters"] = edges.map((_, i) => (i === 0 ? { exist: true, name: "plaster_visual" } : { exist: false }));
  const compact = compactModel(m);
  const shown = compact.rooms[0] as unknown as { plasters?: { walls?: Array<{ wall: string | null; type: string; layer: number }> } };
  assert.ok(shown.plasters?.walls?.some((w) => w.type === "plaster_visual" && w.layer === 1 && w.wall !== null),
    `короткая запись видна в model_get: ${JSON.stringify(shown.plasters)}`);
});

test("453 №4: короткая запись — сверка отделки видит её как полноценную часть слоя 1 (в обе стороны)", () => {
  const polygon = [{ x: 100, y: 50.3 }, { x: 250, y: 50.3 }, { x: 250, y: 364.1 }, { x: 100, y: 364.1 }];
  const edges = [
    { pid: "w1", p1: { x: 100, y: 50.3 }, p2: { x: 100, y: 364.1 } },
    { pid: "w2", p1: { x: 100, y: 364.1 }, p2: { x: 250, y: 364.1 } },
    { pid: "w3", p1: { x: 250, y: 364.1 }, p2: { x: 250, y: 50.299 } },
    { pid: "w4", p1: { x: 250, y: 50.299 }, p2: { x: 100, y: 50.299 } },
  ];
  const walls = Object.fromEntries(edges.map((e, i) => [`w${i + 1}`, { id: `w${i + 1}`, p1: e.p1, p2: e.p2, depth: 10 }]));
  const etalon = { r1: { polygon, edges, plasters: [{ exist: true, parts: { p1: { id: "p1", type: "plaster_visual", layer: 1, line: { p1: { x: 100, y: 50.3 }, p2: { x: 100, y: 364.1 } }, line_wall: { p1: { x: 100, y: 50.3 }, p2: { x: 100, y: 364.1 } }, distance: 313.8 } } }] } };
  const short = { r1: { polygon, edges, plasters: [{ exist: true, name: "plaster_visual" }] } };
  assert.deepEqual(finishCompare(etalon, short, walls, walls, "save").problems, [], "эталон → короткая запись");
  assert.deepEqual(finishCompare(short, etalon, walls, walls, "save").problems, [], "короткая запись → эталон");
});

test("453 №4: apply слоя 2 на короткую запись — слой 1 материализуется, поле name уходит; remove по слою 1 снимает её", () => {
  const m = corridorModel();
  const rid = firstRoomId(m);
  const room = roomsOf(m)[rid]!;
  const wallA = firstWallOf(m);
  const edges = room["edges"] as Array<{ p1: Point; p2: Point; pid?: string }>;
  const edgeIdx = edges.findIndex((e) => e.pid === wallA);
  (room["plasters"] as unknown[]) = edges.map((_, i) => (i === edgeIdx ? { exist: true, name: "plaster_visual" } : { exist: false }));
  const res = applyPlaster(m, rid, { scope: "wall", wallId: wallA, kind: "plaster_full", layer: 2 });
  assert.equal(res.parts, 1);
  const entry = (room["plasters"] as Array<Record<string, unknown>>)[edgeIdx]! as { exist: unknown; name?: unknown; parts: Record<string, Record<string, unknown>> };
  assert.equal(entry.exist, true);
  assert.equal(entry["name"], undefined, "поле name материализовано в часть");
  const types = Object.values(entry.parts).map((p) => [p["type"], p["layer"]]);
  assert.deepEqual(types.sort(), [["plaster_full", 2], ["plaster_visual", 1]], "слой 1 короткой записи сохранён рядом со слоем 2");
  // линия материализованной части = линия ребра (правила drawPlaster бандла)
  const l1 = Object.values(entry.parts).find((p) => p["type"] === "plaster_visual")! as { line: { p1: Point; p2: Point } };
  assert.ok(near(l1.line, edges[edgeIdx]!), "развернутая часть лежит на ребре");
  // remove слоя 1 снимает её, слой 2 остаётся
  const rm = removePlaster(m, rid, { scope: "room", layer: 1 });
  assert.ok(rm.parts >= 1);
  const entry2 = (room["plasters"] as Array<Record<string, unknown>>)[edgeIdx]! as { exist: unknown; parts: Record<string, Record<string, unknown>> };
  assert.equal(entry2["exist"], true);
  assert.deepEqual(Object.values(entry2.parts).map((p) => p["type"]), ["plaster_full"], "снят только слой 1");
  // remove всего снимает и слой 2
  removePlaster(m, rid, { scope: "room" });
  assert.equal(((room["plasters"] as Array<Record<string, unknown>>)[edgeIdx]! as Record<string, unknown>)["exist"], false);
});

// ---------- №5: снятие потолка зонированной комнаты ----------

test("453 №5: снятие потолка сохраняет polygon каждой зоны, меняет только живые записи, возвращает число снятых; следующий apply держит свои полигоны", () => {
  const m = corridorModel();
  const rid = firstRoomId(m);
  const room = roomsOf(m)[rid]!;
  const poly = room["polygon"] as Point[];
  const zonePoly0 = [poly[0]!, poly[1]!, poly[2]!];
  const zonePoly1 = [poly[0]!, poly[2]!, poly[3]!];
  const deadZone = { exist: false, polygon: zonePoly0 };
  room["plasters_ceilings"] = [
    { exist: true, id: "_z0", type: "plaster_full_ceiling", polygon: zonePoly0 },
    { exist: true, id: "_z1", type: "plaster_full_ceiling", polygon: zonePoly1 },
    structuredClone(deadZone),
  ];
  const rm = removePlaster(m, rid, { scope: "room" });
  assert.equal(rm.parts, 2, "сняты только живые зоны (было arr.length)");
  const after = room["plasters_ceilings"] as Array<Record<string, unknown>>;
  assert.equal(after[0]!["exist"], false);
  assert.ok(polyNear(after[0]!["polygon"], zonePoly0), "полигон зоны 0 — её собственный, не комнаты");
  assert.ok(polyNear(after[1]!["polygon"], zonePoly1), "полигон зоны 1 — её собственный");
  assert.deepEqual(after[2], deadZone, "уже пустая зона не тронута");
  assert.equal(after[0]!["type"], undefined, "снятая запись — без типа");
  // следующий apply использует полигоны зон (не всей комнаты дважды)
  applyPlaster(m, rid, { scope: "room", kind: "plaster_visual_ceiling" });
  const reapplied = room["plasters_ceilings"] as Array<Record<string, unknown>>;
  assert.ok(polyNear(reapplied[0]!["polygon"], zonePoly0));
  assert.ok(polyNear(reapplied[1]!["polygon"], zonePoly1));
  assert.ok(polyNear(reapplied[2]!["polygon"], zonePoly0), "пустая зона получает свой сохранённый полигон");
});

// ---------- №6: scope=wall — тот же фильтр skip_materials ----------

function glassWallModel(): Model {
  const edges = [
    { pid: "wg", p1: { x: 0, y: 0 }, p2: { x: 0, y: 100 } },
    { pid: "w2", p1: { x: 0, y: 100 }, p2: { x: 100, y: 100 } },
    { pid: "w3", p1: { x: 100, y: 100 }, p2: { x: 100, y: 0 } },
    { pid: "w4", p1: { x: 100, y: 0 }, p2: { x: 0, y: 0 } },
  ];
  const walls = {
    wg: { id: "wg", p1: { x: 0, y: 0 }, p2: { x: 0, y: 100 }, depth: 10, material: "c_glass" },
    w2: { id: "w2", p1: { x: 0, y: 100 }, p2: { x: 100, y: 100 }, depth: 10, material: "brick" },
    w3: { id: "w3", p1: { x: 100, y: 100 }, p2: { x: 100, y: 0 }, depth: 10, material: "brick" },
    w4: { id: "w4", p1: { x: 100, y: 0 }, p2: { x: 0, y: 0 }, depth: 10, material: "c_bar" },
  };
  return { walls, rooms2: { r1: { polygon: [{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 100 }, { x: 0, y: 100 }], edges } } } as unknown as Model;
}

test("453 №6: apply scope=wall на стеклянной/реечной стене — отказ до изменения модели; соседняя обычная стена ставится", () => {
  const m = glassWallModel();
  const before = structuredClone(roomsOf(m));
  bad(() => applyPlaster(m, "r1", { scope: "wall", wallId: "wg", kind: "plaster_visual" }), "INVALID_ARGUMENT", "c_glass — отказ");
  bad(() => applyIsolation(m, "r1", { scope: "wall", wallId: "wg", kind: "isolation_cotton" }), "INVALID_ARGUMENT", "изоляция на стекле");
  bad(() => applyPlaster(m, "r1", { scope: "wall", wallId: "w4", kind: "plaster_visual" }), "INVALID_ARGUMENT", "реечная стена");
  assert.deepEqual(roomsOf(m), before, "модель не изменилась при отказе");
  // обычная стена той же комнаты — ставится
  const res = applyPlaster(m, "r1", { scope: "wall", wallId: "w2", kind: "plaster_visual" });
  assert.equal(res.parts, 1);
  // scope=room пропускает стекло/рейку, как раньше
  const m2 = glassWallModel();
  const res2 = applyPlaster(m2, "r1", { scope: "room", kind: "plaster_visual" });
  assert.equal(res2.parts, 2, "стекло и рейка пропущены, кирпичные покрыты");
});

// ---------- №7: wall_id при scope=room — отказ ----------

test("453 №7: wall_id вместе с scope=room — отказ до изменения модели (штукатурка и изоляция)", () => {
  const m = corridorModel();
  const rid = firstRoomId(m);
  const wall1 = firstWallOf(m);
  applyPlaster(m, rid, { scope: "wall", wallId: wall1, kind: "plaster_visual" });
  applyIsolation(m, rid, { scope: "wall", wallId: wall1, kind: "isolation_cotton" });
  const before = structuredClone(roomsOf(m));
  bad(() => removePlaster(m, rid, { scope: "room", wallId: wall1 }), "INVALID_ARGUMENT", "plaster: scope=room + wall_id");
  bad(() => removeIsolation(m, rid, { scope: "room", wallId: wall1 }), "INVALID_ARGUMENT", "isolation: scope=room + wall_id");
  assert.deepEqual(roomsOf(m), before, "модель не изменилась при отказе");
  // совместимые вызовы работают
  assert.equal(removePlaster(m, rid, { scope: "wall", wallId: wall1 }).parts, 1);
  assert.equal(removeIsolation(m, rid, { scope: "wall", wallId: wall1 }).parts, 1);
});
