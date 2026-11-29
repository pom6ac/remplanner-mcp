// Этап 459 — закрытие раздела «Восстановление при частичной записи» ревью 456
// (.orca-reports/456-rereview-plaster.md, 2 blocker + 2 major + follow-up) по
// решению координатора — УПРОСТИТЬ пробы вместо учёта ID записей:
// 1) гард ПУСТОЙ КОМНАТЫ до любой записи (все 4 контейнера + скаты *_slopes,
//    живые и короткие записи exist:true, включая потолочную зону exist:true без id);
// 2) восстановление ПО СНИМКУ слотов комнаты целиком (включая пустые зоны с их
//    собственными pc/polygon — major 456 «содержимое до пробы»);
// 3) catch-путь live-пробы: та же комната (probeRid), save только при touched>0;
// 4) отсутствие КАЖДОГО своего ID после remove (follow-up 456) — aliveIdSet;
// экспериментальные скрипты 450-plaster-save-experiment/450-experiment-restore
// удалены из репо (их логи в .orca-reports остаются).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Model, Point } from "../../src/model/types.ts";
import { applyPlaster, applyIsolation } from "../../src/model/plaster.ts";
import {
  aliveIdSet, aliveIdsOf, roomLiningProblems, restoreRoomSnapshot,
  snapshotPresent, snapshotRoomLinings,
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

const part = (id: string, type: string, layer: number): Record<string, unknown> => ({
  id, type, layer,
  line: { p1: { x: 0, y: 0 }, p2: { x: 10, y: 0 } },
  line_wall: { p1: { x: 0, y: 0 }, p2: { x: 10, y: 0 } },
  distance: 10,
});

// ---------- 459 п.2: гард пустой комнаты до любой записи ----------

test("459: гард пустой комнаты — живая и короткая записи в любом контейнере, зона exist:true без id, скат exist:true — все отказы; пустая комната проходит", () => {
  const emptyRoom = (m: Model): void => {
    const room = roomsOf(m)[firstRoomId(m)]!;
    const poly = (room["polygon"] as Point[]).slice(0, 3);
    room["plasters"] = [{ exist: false }];
    room["isolations"] = [];
    room["plasters_ceilings"] = [{ exist: false, pc: { x: 1, y: 2 }, polygon: poly }];
    room["isolations_ceilings"] = [];
    room["plasters_slopes"] = { "_sl1": { exist: false } };
    room["isolations_slopes"] = { "_sl2": { exist: false } };
  };
  // пустая комната (пустые зоны со своими pc/polygon и заглушки скатов) — проблем нет
  const ok = corridorModel();
  emptyRoom(ok);
  assert.deepEqual(roomLiningProblems(ok, firstRoomId(ok)), [], "пустая комната — писать можно");
  // отсутствующая комната — проблем нет (гард по комнате)
  assert.deepEqual(roomLiningProblems(ok, "_nope"), []);

  const cases: Array<[string, (m: Model) => void]> = [
    ["живая запись стены", (m) => { (roomsOf(m)[firstRoomId(m)]!["plasters"] as Array<Record<string, unknown>>)[0] = { exist: true, parts: { _p1: part("_p1", "plaster_visual", 1) } }; }],
    ["короткая запись {exist:true, name}", (m) => { (roomsOf(m)[firstRoomId(m)]!["plasters"] as Array<Record<string, unknown>>)[0] = { exist: true, name: "plaster_visual" }; }],
    ["изоляция на ребре", (m) => { (roomsOf(m)[firstRoomId(m)]!["isolations"] as Array<Record<string, unknown>>) = [{ exist: true, parts: { _i1: part("_i1", "isolation_cotton", 1) } }]; }],
    ["потолочная зона с id", (m) => { (roomsOf(m)[firstRoomId(m)]!["plasters_ceilings"] as Array<Record<string, unknown>>)[0] = { exist: true, id: "_pc1", type: "plaster_full_ceiling", polygon: [] }; }],
    ["потолочная зона exist:true БЕЗ id (невидима прежней проверке пустоты)", (m) => { (roomsOf(m)[firstRoomId(m)]!["plasters_ceilings"] as Array<Record<string, unknown>>)[0] = { exist: true, type: "plaster_full_ceiling", polygon: [] }; }],
    ["потолочная изоляция", (m) => { (roomsOf(m)[firstRoomId(m)]! as Record<string, unknown>)["isolations_ceilings"] = [{ exist: true, id: "_ic1", type: "isolation_membrane", polygon: [] }]; }],
    ["живой скат plasters_slopes", (m) => { (roomsOf(m)[firstRoomId(m)]! as Record<string, unknown>)["plasters_slopes"] = { "_sl1": { exist: true } }; }],
    ["живой скат isolations_slopes", (m) => { (roomsOf(m)[firstRoomId(m)]! as Record<string, unknown>)["isolations_slopes"] = { "_sl2": { exist: true } }; }],
  ];
  for (const [label, mutate] of cases) {
    const m = corridorModel();
    emptyRoom(m);
    mutate(m);
    const problems = roomLiningProblems(m, firstRoomId(m));
    assert.equal(problems.length, 1, `${label}: ровно одна проблема — ${JSON.stringify(problems)}`);
  }
});

// ---------- 459 п.2: восстановление по снимку слотов комнаты ----------

test("459: снимок и восстановление — пустая зона потолка возвращается со СВОИМИ pc и polygon, скаты дословно, повторное восстановление холостое", () => {
  const m = corridorModel();
  const rid = firstRoomId(m);
  const room = roomsOf(m)[rid]!;
  const zonePoly = (room["polygon"] as Point[]).slice(0, 3);
  const ownPc = { x: 5, y: 7 };
  room["plasters"] = [{ exist: false }, { exist: false }];
  room["isolations"] = [];
  room["plasters_ceilings"] = [{ exist: false, pc: ownPc, polygon: structuredClone(zonePoly) }];
  room["isolations_ceilings"] = [];
  room["plasters_slopes"] = { "_sl1": { exist: false } };
  room["isolations_slopes"] = { "_sl2": { exist: false } };

  assert.deepEqual(roomLiningProblems(m, rid), [], "гард: комната пуста — проба возможна");
  const snap = snapshotRoomLinings(m, rid);
  assert.ok(snapshotPresent(snap), "снимок включает контейнеры комнаты");
  // E (ревью 462): скаты *_slopes в снимок не входят — производные, не восстанавливаются
  assert.ok("plasters_ceilings" in snap.values && !("plasters_slopes" in snap.values),
    JSON.stringify(Object.keys(snap.values)));

  // проба: apply стен, потолка и изоляции (в рабочей модели, как в live)
  applyPlaster(m, rid, { scope: "wall", wallId: firstWallOf(m), kind: "plaster_visual" });
  applyPlaster(m, rid, { scope: "room", kind: "plaster_full_ceiling" });
  applyIsolation(m, rid, { scope: "wall", wallId: firstWallOf(m), kind: "isolation_cotton" });
  assert.ok(aliveIdSet(m, rid).size > 0, "после apply в комнате есть записи пробы");
  assert.ok(roomLiningProblems(m, rid).length > 0, "комната после apply не пуста");

  // восстановление: вернуть снимок слотов ЭТОЙ комнаты целиком
  const touched = restoreRoomSnapshot(m, rid, snap);
  assert.equal(touched, 3, "правки: plasters, plasters_ceilings, isolations (скаты и пустой isolations_ceilings не менялись)");
  assert.deepEqual(roomLiningProblems(m, rid), [], "после восстановления комната пуста");
  assert.deepEqual(aliveIdSet(m, rid), new Set(), "живых ID нет");
  const pc = (room["plasters_ceilings"] as Array<Record<string, unknown>>)[0]!;
  assert.deepEqual(pc, { exist: false, pc: ownPc, polygon: zonePoly },
    "пустая зона восстановлена с её СОБСТВЕННЫМИ pc и polygon (major 456 «содержимое до пробы»)");
  assert.deepEqual(room["plasters_slopes"], { "_sl1": { exist: false } }, "скаты пробой не менялись и остались как были (E: не восстанавливаются)");
  assert.deepEqual(room["isolations_slopes"], { "_sl2": { exist: false } });
  // повторное восстановление холостое
  assert.equal(restoreRoomSnapshot(m, rid, snap), 0, "повторное восстановление холостое (touched=0)");
});

test("459: restoreRoomSnapshot при touched=0 — идентичная модель даёт 0 правок (ядро запрета save в catch)", () => {
  const m = corridorModel();
  const rid = firstRoomId(m);
  const snap = snapshotRoomLinings(m, rid);
  assert.equal(restoreRoomSnapshot(structuredClone(m), rid, snap), 0,
    "модель не менялась с момента снимка — восстанавливать нечего, touched=0");
});

// ---------- 459 follow-up: отсутствие КАЖДОГО своего ID ----------

test("459: aliveIdSet собирает ID всех контейнеров (части, зоны, маркеры name) — per-ID проверка отсутствия находит одиночный остаток", () => {
  const m = corridorModel();
  const rid = firstRoomId(m);
  const room = roomsOf(m)[rid]!;
  const edges = room["edges"] as Array<{ pid?: string }>;
  room["plasters"] = edges.map((_, i) => (i === 0 ? { exist: true, parts: { _p1: part("_p1", "plaster_visual", 1), _p2: part("_p2", "plaster_full", 2) } } : { exist: false }));
  room["plasters_ceilings"] = [{ exist: true, id: "_pc1", type: "plaster_full_ceiling", polygon: (room["polygon"] as Point[]).slice(0, 3) }];
  room["isolations"] = edges.map((_, i) => (i === 0 ? { exist: true, name: "isolation_cotton" } : { exist: false }));
  const ids = aliveIdSet(m, rid);
  assert.ok(ids.has("_p1") && ids.has("_p2") && ids.has("_pc1") && ids.has("name:isolation_cotton"),
    `все ID собраны: ${[...ids].sort().join(", ")}`);
  assert.deepEqual(aliveIdsOf(m, rid, "plasters").get(0), ["_p1", "_p2"]);
  // per-ID: даже один выживший ID — остаток (отрицание «все живы» это пропускало);
  // снимаем всё, кроме _p1
  const m2 = structuredClone(m);
  const pl = (roomsOf(m2)[rid]!["plasters"] as Array<Record<string, unknown>>)[0]! as { parts: Record<string, unknown> };
  delete pl.parts["_p2"];
  (roomsOf(m2)[rid]!["plasters_ceilings"] as Array<Record<string, unknown>>)[0] = { exist: false };
  (roomsOf(m2)[rid]!["isolations"] as Array<Record<string, unknown>>)[0] = { exist: false };
  const leftover = [...ids].filter((id) => aliveIdSet(m2, rid).has(id));
  assert.deepEqual(leftover, ["_p1"], "из двух ID стены выжил один — он и назван");
});

// ---------- 459 п.3: catch-путь live-пробы (та же комната, save только при touched>0) ----------

test("459: live-проба — гард пустой комнаты до записи, снимок до записи, catch по той же комнате и снимку, save в catch по СЕРВЕРНОЙ модели (ревью 462 D), per-ID отсутствие", () => {
  const src = readFileSync(join(ROOT, "scripts", "probes", "450-plaster-isolation-live.ts"), "utf8");
  // гард пустой КОМНАТЫ (не только рёбер цели) — бэкап и рабочая модель
  assert.ok(src.includes("guardEmptyRoom(bm, \"бэкап\")") && src.includes("guardEmptyRoom(ws.model as Model, \"рабочая модель\")"),
    "гард пустой комнаты по бэкапу и рабочей модели");
  assert.ok(src.includes("roomLiningProblems"), "гард через roomLiningProblems (вся комната, включая зоны без id и скаты)");
  // снимок ДО записи, восстановление по нему
  assert.ok(src.includes("snapshotRoomLinings(ws.model as Model, rid)"), "снимок слотов комнаты снят до записи");
  assert.ok(src.includes("restoreRoomSnapshot(m, rid, snap!)"), "штатное восстановление по снимку");
  // D (ревью 462): решение о restore-save по серверной модели — и на штатном
  // пути, и в catch; перечитанный план в рабочую копию перед восстановлением
  assert.ok(src.includes("restoreTouchedOnServer"), "решение о записи по серверной модели (restoreTouchedOnServer)");
  assert.ok(src.includes("const restoreSnap = snap") && src.includes("restoreRoomSnapshot(m, probeRid, restoreSnap)"),
    "catch-восстановление по ТОЙ ЖЕ комнате (probeRid) и ТОМУ ЖЕ снимку (restoreSnap — сужение snap)");
  assert.ok(/if \(serverTouched > 0\) \{[\s\S]*?assertUnchanged\("save:restore-catch"\)/.test(src),
    "save в catch выполняется только при фактическом остатке пробы на сервере");
  assert.ok(src.includes("остатка пробы на сервере нет"), "при остатке 0 save в catch не выполняется");
  // неопределённый save — без следующих apply, к восстановлению и сверке
  assert.ok(src.includes("SaveUncertainError"), "неопределённый результат save прерывает фазы записи");
  assert.ok(src.includes("следующие apply не запускаются"), "сообщение о переходе к восстановлению");
  // E (ревью 462): скаты не восстанавливаются, sig без словарей *_slopes
  assert.ok(src.includes("sigNoSlopes"), "итоговая сверка sig без словарей *_slopes (E)");
  // follow-up: отсутствие КАЖДОГО своего ID (не отрицание «все живы»)
  assert.ok(src.includes("ourIds.filter((id) => finalSet.has(id))"), "per-ID проверка остатка после remove");
  // после восстановления — независимое чтение и sig (в catch)
  assert.ok(src.includes("sig (catch, без *_slopes) vs backup"), "в catch: независимое чтение и сверка sig");
  // прежний журнал ID-записей больше не используется
  assert.ok(!src.includes("captureOwn") && !src.includes("restoreOwnByIds") && !src.includes("ownRecordsAlive"),
    "учёт ID записей (captureOwn/restoreOwnByIds) из пробы убран — решение координатора 459");
});

test("459: экспериментальные скрипты 450 удалены из репо (логи в .orca-reports остаются)", async () => {
  const { existsSync } = await import("node:fs");
  for (const f of ["450-plaster-save-experiment.ts", "450-experiment-restore.ts"]) {
    assert.equal(existsSync(join(ROOT, "scripts", "probes", f)), false, `${f} удалён`);
  }
});
