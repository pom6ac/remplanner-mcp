// Этап 457 — фикс-2 по повторному ревью 456 (.orca-reports/456-rereview-plaster.md),
// частично закрытые №1–4:
// №1 apply scope=wall затрагивает ВСЕ рёбра с этим pid — гард пустых целей по всем
//    рёбрам цели до записи, журнал хранит исходные части затронутых рёбер (откат
//    восстанавливает прежние части, а не только удаляет новые) — ПЕРЕРАБОТАНО в 459:
//    вместо учёта ID записей — гард пустой КОМНАТЫ и восстановление по снимку
//    слотов (tests/unit/459-fix3-plaster.test.ts);
// №2 результат финальной сверка READONLY (checkFinal) учитывается в коде выхода
//    обоих скриптов 450 (в 459 проба-эксперимент удалена — осталась live-проба);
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
import { finalExitCode } from "../../scripts/probes/probe-guard.ts";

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

/** Часть DecorLineBase для тестов №4. */
const part = (id: string, type: string, layer: number, x2: number): Record<string, unknown> => ({
  id, type, layer,
  line: { p1: { x: 0, y: 0 }, p2: { x: x2, y: 0 } },
  line_wall: { p1: { x: 0, y: 0 }, p2: { x: x2, y: 0 } },
  distance: x2,
});

// ---------- №2: финальная сверка READONLY в коде выхода ----------

test("457 №2: finalExitCode — расхождение READONLY даёт ненулевой код при любом локальном", () => {
  assert.equal(finalExitCode(0, false), 0, "без расхождения — локальный код");
  assert.equal(finalExitCode(3, false), 3);
  assert.equal(finalExitCode(0, true), 1, "раньше process.exit(0) затирал process.exitCode гарда");
  assert.equal(finalExitCode(1, true), 1);
});

test("457 №2: live-проба 450 включает результат checkFinal в итоговый код выхода", () => {
  // 459: 450-experiment-restore.ts удалена из репо (решение координатора —
  // упростить пробы); финальная сверка осталась в live-пробе
  for (const f of ["450-plaster-isolation-live.ts"]) {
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
