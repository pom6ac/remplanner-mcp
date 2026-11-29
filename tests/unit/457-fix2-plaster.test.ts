// Этап 457 — фикс-2 по повторному ревью 456 (.orca-reports/456-rereview-plaster.md),
// частично закрытые №1–4:
// №1 apply scope=wall затрагивает ВСЕ рёбра с этим pid — гард пустых целей по всем
//    рёбрам цели до записи, журнал хранит исходные части затронутых рёбер (откат
//    восстанавливает прежние части, а не только удаляет новые);
// №2 результат финальной сверка READONLY (checkFinal) учитывается в коде выхода
//    обоих скриптов 450;
// №3 сверка потолочных зон — по расположению полигонов с допуском и выживанию
//    КАЖДОЙ ожидаемой зоны при split;
// №4 смешанная короткая форма: разворачивание name не подавляется частью того же
//    типа на другом слое; apply не оживляет запись exist:false.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Model, Point } from "../../src/model/types.ts";
import { applyPlaster } from "../../src/model/plaster.ts";
import { finishCompare, liningEntryParts } from "../../src/model/finish.ts";
import { McpError } from "../../src/errors.ts";
import { finalExitCode } from "../../scripts/probes/probe-guard.ts";
import {
  aliveIdsOf, captureOwn, entriesOf, ownRecordsAlive, restoreOwnByIds, targetEdgeProblems,
  type LiningKey,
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

/** Комната с двумя рёбрами ОДНОЙ стены (pid w1 — рёбра 0 и 1, ревью 456 №1). */
function twoEdgesOneWallModel(): Model {
  const edges = [
    { pid: "w1", p1: { x: 0, y: 0 }, p2: { x: 50, y: 0 } },
    { pid: "w1", p1: { x: 50, y: 0 }, p2: { x: 100, y: 0 } },
    { pid: "w2", p1: { x: 100, y: 0 }, p2: { x: 100, y: 100 } },
    { pid: "w3", p1: { x: 100, y: 100 }, p2: { x: 0, y: 0 } },
  ];
  const walls = {
    w1: { id: "w1", p1: { x: 0, y: 0 }, p2: { x: 100, y: 0 }, depth: 10, material: "brick" },
    w2: { id: "w2", p1: { x: 100, y: 0 }, p2: { x: 100, y: 100 }, depth: 10, material: "brick" },
    w3: { id: "w3", p1: { x: 100, y: 100 }, p2: { x: 0, y: 0 }, depth: 10, material: "brick" },
  };
  const room = {
    polygon: [{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 100 }, { x: 0, y: 100 }],
    edges,
  };
  return { walls, rooms2: { r1: room } } as unknown as Model;
}

const part = (id: string, type: string, layer: number, x2: number): Record<string, unknown> => ({
  id, type, layer,
  line: { p1: { x: 0, y: 0 }, p2: { x: x2, y: 0 } },
  line_wall: { p1: { x: 0, y: 0 }, p2: { x: x2, y: 0 } },
  distance: x2,
});

// ---------- №1: все рёбра цели до записи; журнал с исходными частями ----------

test("457 №1: гард пустых целей видит запись на ВТОРОМ ребре той же стены (отказ до записи)", () => {
  const m = twoEdgesOneWallModel();
  const room = roomsOf(m)["r1"]!;
  // чужой слой 1 на втором ребре стены w1
  room["plasters"] = [
    { exist: false },
    { exist: true, parts: { _foreign1: part("_foreign1", "plaster_full", 1, 50) } },
    { exist: false },
    { exist: false },
  ];
  const problems = targetEdgeProblems(m, "r1", "w1", "plasters", "штукатурка");
  assert.equal(problems.length, 1, JSON.stringify(problems));
  assert.ok(problems[0]!.includes("ребре 1"), `проблема называет второе ребро: ${problems[0]}`);
  assert.ok(problems[0]!.includes("_foreign1"));
  // чужая запись на ребре ДРУГОЙ стены — не цель w1, гард молчит
  const m2 = twoEdgesOneWallModel();
  (roomsOf(m2)["r1"]!["plasters"] as Array<Record<string, unknown>>) = [
    { exist: false }, { exist: false },
    { exist: true, parts: { _foreign2: part("_foreign2", "plaster_full", 1, 100) } },
    { exist: false },
  ];
  assert.deepEqual(targetEdgeProblems(m2, "r1", "w1", "plasters", "штукатурка"), [], "ребро w2 — не цель apply по w1");
  // изоляция на целевом ребре — тоже проблема
  const m3 = twoEdgesOneWallModel();
  (roomsOf(m3)["r1"]! as Record<string, unknown>)["isolations"] = [
    { exist: true, parts: { _foreign3: part("_foreign3", "isolation_cotton", 1, 50) } },
    { exist: false }, { exist: false }, { exist: false },
  ];
  assert.equal(targetEdgeProblems(m3, "r1", "w1", "isolations", "изоляция").length, 1);
  // чистые цели — пустой список
  const m4 = twoEdgesOneWallModel();
  assert.deepEqual(targetEdgeProblems(m4, "r1", "w1", "plasters", "штукатурка"), []);
});

test("457 №1: журнал хранит исходные части затронутых рёбер — откат восстанавливает прежний слой 1 второго ребра", () => {
  const m = twoEdgesOneWallModel();
  const room = roomsOf(m)["r1"]!;
  const foreign = part("_foreign1", "plaster_full", 1, 50);
  room["plasters"] = [
    { exist: false },
    { exist: true, parts: { _foreign1: foreign } },
    { exist: false },
    { exist: false },
  ];
  const beforeIds = aliveIdsOf(m, "r1", "plasters");
  const beforeEntries = entriesOf(m, "r1", "plasters");
  // apply (в обход гарда — как частичная запись): слой 1 ВЫТЕСНЯЕТ чужую часть
  // на втором ребре, журнал из одних новых ID её потерял бы
  const res = applyPlaster(m, "r1", { scope: "wall", wallId: "w1", kind: "plaster_visual" });
  assert.equal(res.parts, 2, "apply затронул ОБА ребра стены w1");
  const own = captureOwn(beforeIds, aliveIdsOf(m, "r1", "plasters"), "plasters", beforeEntries);
  assert.equal(own.length, 2, "журнал: по записи на каждое затронутое ребро");
  assert.ok(own.every((r) => r.original !== undefined), "у каждой записи журнала есть исходная запись ребра");
  assert.ok(!own.flatMap((r) => r.ids).includes("_foreign1"), "чужой ID не попал в журнал пробы");
  // откат: исходные записи восстановлены дословно, своих записей нет
  const touched = restoreOwnByIds(m, "r1", own);
  assert.equal(touched, 2, "восстановлены оба затронутых ребра");
  const after = room["plasters"] as Array<Record<string, unknown>>;
  assert.deepEqual(after[0], { exist: false }, "первое ребро вернулось к пустой записи");
  assert.deepEqual(
    after[1],
    { exist: true, parts: { _foreign1: foreign } },
    "второе ребро восстановлено с прежней частью слоя 1 (не только удалением новой)",
  );
  assert.ok(!ownRecordsAlive(m, "r1", own), "своих записей после отката нет");
  // повторный откат холостое
  assert.equal(restoreOwnByIds(m, "r1", own), 0);
});

test("457 №1: откат по исходной записи восстанавливает и потолочную зону (exist:false с её polygon)", () => {
  const m = corridorModel();
  const rid = firstRoomId(m);
  const room = roomsOf(m)[rid]!;
  const zonePoly = (room["polygon"] as Point[]).slice(0, 3);
  room["plasters_ceilings"] = [{ exist: false, polygon: structuredClone(zonePoly) }];
  const beforeIds = aliveIdsOf(m, rid, "plasters_ceilings");
  const beforeEntries = entriesOf(m, rid, "plasters_ceilings");
  applyPlaster(m, rid, { scope: "room", kind: "plaster_full_ceiling" });
  const own = captureOwn(beforeIds, aliveIdsOf(m, rid, "plasters_ceilings"), "plasters_ceilings", beforeEntries);
  assert.equal(own.length, 1);
  restoreOwnByIds(m, rid, own);
  const after = room["plasters_ceilings"] as Array<Record<string, unknown>>;
  assert.equal(after[0]!["exist"], false);
  assert.deepEqual(after[0]!["polygon"], zonePoly, "исходная пустая зона восстановлена с её polygon");
});

// ---------- №2: финальная сверка READONLY в коде выхода ----------

test("457 №2: finalExitCode — расхождение READONLY даёт ненулевой код при любом локальном", () => {
  assert.equal(finalExitCode(0, false), 0, "без расхождения — локальный код");
  assert.equal(finalExitCode(3, false), 3);
  assert.equal(finalExitCode(0, true), 1, "раньше process.exit(0) затирал process.exitCode гарда");
  assert.equal(finalExitCode(1, true), 1);
});

test("457 №2: оба скрипта 450 включают результат checkFinal в итоговый код выхода", () => {
  for (const f of ["450-plaster-isolation-live.ts", "450-experiment-restore.ts"]) {
    const src = readFileSync(join(ROOT, "scripts", "probes", f), "utf8");
    assert.ok(src.includes("finalChanged = await roGuard.checkFinal"), `${f}: результат checkFinal сохраняется`);
    assert.ok(src.includes("exitCode = finalExitCode(exitCode, finalChanged)"), `${f}: итоговый код через finalExitCode`);
  }
});

// ---------- №3: расположение потолочных зон ----------

const BIG = [{ x: 0, y: 0 }, { x: 200, y: 0 }, { x: 200, y: 100 }, { x: 0, y: 100 }];
const LEFT = [{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 100 }, { x: 0, y: 100 }];
const RIGHT = [{ x: 100, y: 0 }, { x: 200, y: 0 }, { x: 200, y: 100 }, { x: 100, y: 100 }];
const zone = (id: string, p: Point[]): Record<string, unknown> => ({ exist: true, id, type: "plaster_full_ceiling", polygon: p });

test("457 №3: потолочные зоны — замена зоны другой той же площади в другом месте — потеря", () => {
  const exp = { r1: { polygon: BIG, plasters_ceilings: [zone("_zl", LEFT)] } };
  // та же зона — норма
  assert.deepEqual(finishCompare(structuredClone(exp), structuredClone(exp), undefined, undefined, "save").problems, []);
  // та же площадь (половина квадрата), но противоположная половина — потеря
  const got = { r1: { polygon: BIG, plasters_ceilings: [zone("_z9", RIGHT)] } };
  const res = finishCompare(exp, got, undefined, undefined, "save");
  assert.ok(res.problems.some((p) => p.includes("потолочная штукатурка")), JSON.stringify(res.problems));
  assert.ok(res.losses.some((l) => l.kind === "plaster"));
});

test("457 №3: split — каждая ожидаемая зона обязана выжить (две противоположные половины квадрата)", () => {
  const exp = { r1: { polygon: BIG, plasters_ceilings: [zone("_zl", LEFT), zone("_zr", RIGHT)] } };
  // обе половины выжили в своих частях — норма
  const ok = finishCompare(
    exp,
    { a: { polygon: LEFT, plasters_ceilings: [zone("_za", LEFT)] }, b: { polygon: RIGHT, plasters_ceilings: [zone("_zb", RIGHT)] } },
    undefined, undefined, "normalize",
  );
  assert.ok(!ok.problems.some((p) => p.includes("потолочная штукатурка")), JSON.stringify(ok.problems));
  // выжила только левая: правая потеряна — потеря, несмотря на живую зону того же типа
  const lost = finishCompare(
    { r1: structuredClone(exp.r1) },
    { a: { polygon: LEFT, plasters_ceilings: [zone("_za", LEFT)] }, b: { polygon: RIGHT } },
    undefined, undefined, "normalize",
  );
  assert.ok(lost.problems.some((p) => p.includes("потолочная штукатурка") && p.includes("split")), JSON.stringify(lost.problems));
  // старое поведение (достаточно одной зоны любого из ожидаемых типов) скрыло бы потерю
});

// ---------- №4: смешанная короткая форма ----------

test("457 №4: смешанная форма — name разворачивается при явной части того же типа на другом слое", () => {
  // чтение: короткая запись + явная часть слоя 2 того же типа — часть слоя 1 из name видна
  const edge = { p1: { x: 0, y: 0 }, p2: { x: 50, y: 0 } };
  const mixed = { exist: true, name: "plaster_visual", parts: { _x2: part("_x2", "plaster_visual", 2, 50) } };
  const parts = liningEntryParts(mixed, edge);
  assert.ok(parts["_byname_plaster_visual"], `слой 1 из name материализован: ${JSON.stringify(Object.keys(parts))}`);
  assert.equal((parts["_byname_plaster_visual"] as Record<string, unknown>)["layer"], 1);
  // явная часть того же типа на слое 1 — разворачивание подавлено (без дубля)
  const sameLayer = { exist: true, name: "plaster_visual", parts: { _x1: part("_x1", "plaster_visual", 1, 50) } };
  assert.equal(liningEntryParts(sameLayer, edge)["_byname_plaster_visual"], undefined);
  // exist:false с name — части нет (иначе apply оживляет снятый слой)
  assert.deepEqual(liningEntryParts({ exist: false, name: "plaster_visual" }, edge), {});
});

test("457 №4: apply слоя 2 на смешанной форме — слой 1 из name сохранён, явный слой 2 заменён", () => {
  const m = corridorModel();
  const rid = firstRoomId(m);
  const room = roomsOf(m)[rid]!;
  const wallA = firstWallOf(m);
  const edges = room["edges"] as Array<{ p1: Point; p2: Point; pid?: string }>;
  const idx = edges.findIndex((e) => e.pid === wallA);
  room["plasters"] = edges.map((_, i) =>
    i === idx ? { exist: true, name: "plaster_visual", parts: { _x2: part("_x2", "plaster_visual", 2, 10) } } : { exist: false });
  const res = applyPlaster(m, rid, { scope: "wall", wallId: wallA, kind: "plaster_full", layer: 2 });
  assert.equal(res.parts, 1);
  const entry = (room["plasters"] as Array<Record<string, unknown>>)[idx]! as { exist: unknown; name?: unknown; parts: Record<string, Record<string, unknown>> };
  assert.equal(entry.exist, true);
  assert.equal(entry["name"], undefined, "name материализован в часть");
  const types = Object.values(entry.parts).map((p) => [p["type"], p["layer"]]).sort();
  assert.deepEqual(types, [["plaster_full", 2], ["plaster_visual", 1]], "слой 1 из name пережил замену слоя 2");
  assert.ok(!("_x2" in entry.parts), "прежняя явная часть слоя 2 заменена");
});

test("457 №4: apply слоя 2 при явной части того же типа на слое 1 — без дубля из name", () => {
  const m = corridorModel();
  const rid = firstRoomId(m);
  const room = roomsOf(m)[rid]!;
  const wallA = firstWallOf(m);
  const edges = room["edges"] as Array<{ p1: Point; p2: Point; pid?: string }>;
  const idx = edges.findIndex((e) => e.pid === wallA);
  room["plasters"] = edges.map((_, i) =>
    i === idx ? { exist: true, name: "plaster_visual", parts: { _x1: part("_x1", "plaster_visual", 1, 10) } } : { exist: false });
  applyPlaster(m, rid, { scope: "wall", wallId: wallA, kind: "plaster_full", layer: 2 });
  const entry = (room["plasters"] as Array<Record<string, unknown>>)[idx]! as { parts: Record<string, Record<string, unknown>> };
  assert.deepEqual(
    Object.values(entry.parts).map((p) => [p["type"], p["layer"]]).sort(),
    [["plaster_full", 2], ["plaster_visual", 1]],
    "ровно одна часть слоя 1 того же типа",
  );
});

test("457 №4: apply не оживляет запись exist:false с полем name", () => {
  const m = corridorModel();
  const rid = firstRoomId(m);
  const room = roomsOf(m)[rid]!;
  const wallA = firstWallOf(m);
  const edges = room["edges"] as Array<{ p1: Point; p2: Point; pid?: string }>;
  const idx = edges.findIndex((e) => e.pid === wallA);
  room["plasters"] = edges.map((_, i) => (i === idx ? { exist: false, name: "plaster_visual" } : { exist: false }));
  applyPlaster(m, rid, { scope: "wall", wallId: wallA, kind: "plaster_full", layer: 2 });
  const entry = (room["plasters"] as Array<Record<string, unknown>>)[idx]! as { exist: unknown; parts: Record<string, Record<string, unknown>> };
  const types = Object.values(entry.parts).map((p) => [p["type"], p["layer"]]);
  assert.deepEqual(types, [["plaster_full", 2]], "снятый слой 1 из name не воскрешён");
});
