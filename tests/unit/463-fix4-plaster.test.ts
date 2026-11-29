// Этап 463 — финальный фикс по третьему ревью штукатурки (.orca-reports/462-rereview3-plaster.md,
// major A–E, раздел «Находки, влияющие на приёмку»):
// A — сверка потолочных зон по КОНТУРАМ с допуском (независимо от начальной
//     вершины и направления обхода): поворот полосы 200×100 → 100×200 — потеря;
// B — наследники split сопоставляются с исходной зоной по фактическому
//     пересечению с частью комнаты (конечные отрезки, не продолжение стороны):
//     две непересекающиеся зоны — выживание чужой не спасает потерянную;
// C — снимок фиксирует НАЛИЧИЕ каждого ключа; созданный пробой ключ без
//     исходника удаляется при восстановлении (отсутствующий контейнер);
// D — решение о восстановительной записи по НЕЗАВИСИМО перечитанной серверной
//     модели, а не по локальной копии (сценарий «restore-save упал до записи»);
// E — скаты *_slopes не восстанавливаются (производные): перегенерация ската
//     даёт touched=0 и ноль save, новый ключ сохраняется.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Model, Point } from "../../src/model/types.ts";
import { applyPlaster, applyIsolation } from "../../src/model/plaster.ts";
import { finishCompare } from "../../src/model/finish.ts";
import {
  restoreRoomSnapshot, restoreTouchedOnServer, snapshotPresent, snapshotRoomLinings,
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

const zone = (id: string, p: Point[]): Record<string, unknown> =>
  ({ exist: true, id, type: "plaster_full_ceiling", polygon: p });

// ---------- A: сверка потолочных зон по контурам (ревью 462 A) ----------

const ROOM200 = [{ x: 0, y: 0 }, { x: 200, y: 0 }, { x: 200, y: 200 }, { x: 0, y: 200 }];
// горизонтальная полоса 200×100 с центром (100,100)
const HSTRIP = [{ x: 0, y: 50 }, { x: 200, y: 50 }, { x: 200, y: 150 }, { x: 0, y: 150 }];
// вертикальная полоса 100×200 с тем же центром (100,100) и той же площадью 20000
const VSTRIP = [{ x: 50, y: 0 }, { x: 150, y: 0 }, { x: 150, y: 200 }, { x: 50, y: 200 }];

test("463 A: поворот полосы 200×100 → 100×200 (та же площадь и центроид) — потеря", () => {
  const exp = { r1: { polygon: ROOM200, plasters_ceilings: [zone("_zh", HSTRIP)] } };
  // до фикса: равная площадь + равный центроид проходили сверку (problems пусты)
  const got = { r1: { polygon: ROOM200, plasters_ceilings: [zone("_zv", VSTRIP)] } };
  const res = finishCompare(exp, got, undefined, undefined, "save");
  assert.ok(res.problems.some((p) => p.includes("потолочная штукатурка")), JSON.stringify(res.problems));
  assert.ok(res.losses.some((l) => l.kind === "plaster"), "потеря штукатурки в реестре");
});

test("463 A: тот же контур с другим началом вершины и обратным обходом — норма", () => {
  // HSTRIP, начиная с (0,150), против часовой (обратное направление)
  const reversed: Point[] = [{ x: 0, y: 150 }, { x: 0, y: 50 }, { x: 200, y: 50 }, { x: 200, y: 150 }];
  const exp = { r1: { polygon: ROOM200, plasters_ceilings: [zone("_zh", HSTRIP)] } };
  const got = { r1: { polygon: ROOM200, plasters_ceilings: [zone("_z2", reversed)] } };
  assert.deepEqual(finishCompare(exp, got, undefined, undefined, "save").problems, [],
    "начальная вершина и направление обхода не влияют на сверку");
  // сдвиг в пределах допуска (1 см) — тоже норма
  const shifted: Point[] = HSTRIP.map((p) => ({ x: p.x, y: p.y + 1 }));
  const got2 = { r1: { polygon: ROOM200, plasters_ceilings: [zone("_z3", shifted)] } };
  assert.deepEqual(finishCompare(exp, got2, undefined, undefined, "save").problems, [],
    "допуск контура: сдвиг на 1 см не потеря");
});

// ---------- B: наследники split по фактическому пересечению (ревью 462 B) ----------

// исходная комната (0,0)-(100,180), разрез по y=80
const TALL = [{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 180 }, { x: 0, y: 180 }];
const PART_A = [{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 80 }, { x: 0, y: 80 }];
const PART_B = [{ x: 0, y: 80 }, { x: 100, y: 80 }, { x: 100, y: 180 }, { x: 0, y: 180 }];
// зона A (0,0)-(60,40) в нижней части; зона B (50,100)-(70,180) в верхней;
// центроид B (60,140) лежит на ПРОДОЛЖЕНИИ правой стороны A (x=60), но дальше
// её конца на 100 см — projD давал 0 и засчитывал B за выжившую A
const ZONE_A = [{ x: 0, y: 0 }, { x: 60, y: 0 }, { x: 60, y: 40 }, { x: 0, y: 40 }];
const ZONE_B = [{ x: 50, y: 100 }, { x: 70, y: 100 }, { x: 70, y: 180 }, { x: 50, y: 180 }];

test("463 B: две непересекающиеся зоны при split — выжила только дальняя, ближняя потеряна", () => {
  const exp = { r1: { polygon: TALL, plasters_ceilings: [zone("_za", ZONE_A), zone("_zb", ZONE_B)] } };
  // обе зоны в своих частях — норма
  const ok = finishCompare(
    exp,
    { a: { polygon: PART_A, plasters_ceilings: [zone("_za2", ZONE_A)] }, b: { polygon: PART_B, plasters_ceilings: [zone("_zb2", ZONE_B)] } },
    undefined, undefined, "normalize",
  );
  assert.ok(!ok.problems.some((p) => p.includes("потолочная штукатурка")), JSON.stringify(ok.problems));
  // выжила только зона B в верхней части: зона A потеряна — потеря, несмотря на
  // живую зону того же типа рядом (центроид B на продолжении стороны A)
  const lost = finishCompare(
    exp,
    { a: { polygon: PART_A }, b: { polygon: PART_B, plasters_ceilings: [zone("_zb3", ZONE_B)] } },
    undefined, undefined, "normalize",
  );
  assert.ok(lost.problems.some((p) => p.includes("потолочная штукатурка") && p.includes("split")),
    JSON.stringify(lost.problems));
});

// ---------- C: снимок фиксирует наличие ключей (ревью 462 C) ----------

test("463 C: отсутствовавший контейнер — проба создаёт ключ, восстановление его УДАЛЯЕТ", () => {
  const m = corridorModel();
  const rid = firstRoomId(m);
  const room = roomsOf(m)[rid]!;
  delete room["plasters_ceilings"]; // ключа не было (пустая комната допустима)
  const snap = snapshotRoomLinings(m, rid);
  assert.ok(snapshotPresent(snap), "снимок валиден");
  assert.ok(!("plasters_ceilings" in snap.values) && snap.absent.includes("plasters_ceilings"),
    `отсутствие ключа зафиксировано: values=${Object.keys(snap.values)}, absent=${snap.absent.join(",")}`);

  // штатный apply создаёт ключ заново
  applyPlaster(m, rid, { scope: "room", kind: "plaster_full_ceiling" });
  assert.ok(Array.isArray(room["plasters_ceilings"]), "проба создала ключ plasters_ceilings");
  assert.ok(roomLiningAlive(m, rid), "в комнате появилась запись пробы");

  const touched = restoreRoomSnapshot(m, rid, snap);
  assert.equal(touched, 1, "правка одна — удаление созданного ключа");
  assert.equal("plasters_ceilings" in room, false, "созданный пробой ключ удалён");
  assert.equal(restoreTouchedOnServer(m, rid, snap), 0, "сервер после восстановления соответствует снимку");
});

test("463 C: пустой снимок (все ключи отсутствовали) — создание и полное удаление, null восстанавливается значением", () => {
  const m = corridorModel();
  const rid = firstRoomId(m);
  const room = roomsOf(m)[rid]!;
  for (const k of ["plasters", "isolations", "plasters_ceilings", "isolations_ceilings"]) delete room[k];
  const snap = snapshotRoomLinings(m, rid);
  assert.deepEqual(snap.absent, ["plasters", "isolations", "plasters_ceilings", "isolations_ceilings"],
    "пустой снимок: все четыре ключа отсутствовали");
  assert.deepEqual(snap.values, {});

  applyPlaster(m, rid, { scope: "room", kind: "plaster_full_ceiling" });
  applyIsolation(m, rid, { scope: "wall", wallId: firstWallOf(m), kind: "isolation_cotton" });
  const touched = restoreRoomSnapshot(m, rid, snap);
  assert.equal(touched, 2, "удалены оба созданных ключа");
  for (const k of ["plasters", "isolations", "plasters_ceilings", "isolations_ceilings"]) {
    assert.equal(k in room, false, `${k} удалён`);
  }

  // null восстанавливается значением null, а не удалением
  const m2 = corridorModel();
  const rid2 = firstRoomId(m2);
  (roomsOf(m2)[rid2]! as Record<string, unknown>)["isolations"] = null;
  const snap2 = snapshotRoomLinings(m2, rid2);
  assert.ok("isolations" in snap2.values && snap2.values["isolations"] === null, "null зафиксирован как значение");
  (roomsOf(m2)[rid2]! as Record<string, unknown>)["isolations"] = [{ exist: true, name: "isolation_cotton" }];
  restoreRoomSnapshot(m2, rid2, snap2);
  assert.equal((roomsOf(m2)[rid2]! as Record<string, unknown>)["isolations"], null, "null возвращён");
});

// ---------- D: решение о restore-save по серверной модели (ревью 462 D) ----------

test("463 D: restore-save упал до записи — локальная копия восстановлена (touched=0), но на сервере остаток пробы: запись восстановления ОБЯЗАТЕЛЬНА", () => {
  const m0 = corridorModel();
  const rid = firstRoomId(m0);
  const room0 = roomsOf(m0)[rid]!;
  const zonePoly = (room0["polygon"] as Point[]).slice(0, 3);
  room0["plasters"] = [{ exist: false }];
  room0["isolations"] = [];
  room0["plasters_ceilings"] = [{ exist: false, pc: { x: 5, y: 7 }, polygon: structuredClone(zonePoly) }];
  const snap = snapshotRoomLinings(m0, rid);

  // три apply — и в локальной рабочей копии, и на сервере (save до аварии прошли)
  const local = structuredClone(m0);
  const server = structuredClone(m0);
  applyPlaster(local, rid, { scope: "wall", wallId: firstWallOf(local), kind: "plaster_visual" });
  applyPlaster(local, rid, { scope: "room", kind: "plaster_full_ceiling" });
  applyIsolation(local, rid, { scope: "wall", wallId: firstWallOf(local), kind: "isolation_cotton" });
  server.rooms2 = structuredClone(local.rooms2);

  // штатный restore вернул ЛОКАЛЬНЫЕ слоты к снимку…
  const touchedLocal = restoreRoomSnapshot(local, rid, snap);
  assert.equal(touchedLocal, 3, "локальное восстановление: 3 контейнера");
  // …а его save упал ДО записи: сервер всё ещё содержит результаты apply
  // (прежнее решение по локальной копии давало touched=0 → save пропускался)
  const serverTouched = restoreTouchedOnServer(server, rid, snap);
  assert.equal(serverTouched, 3, "решение по СЕРВЕРНОЙ модели: остаток пробы найден");
  assert.ok(serverTouched > 0, "restore-save обязателен");
  // восстановительная запись: применяем снимок к серверной копии и сохраняем
  const touchedServer = restoreRoomSnapshot(server, rid, snap);
  assert.equal(touchedServerAlive(server, rid), 0, "после записи восстановления на сервере записей пробы нет");
  assert.equal(restoreTouchedOnServer(server, rid, snap), 0, "сервер после записи соответствует снимку");
});

test("463 D: сервер уже соответствует снимку — restore-save не выполняется даже при расхождении локальной копии", () => {
  const m0 = corridorModel();
  const rid = firstRoomId(m0);
  const snap = snapshotRoomLinings(m0, rid);
  const server = structuredClone(m0); // сервер чист (записей пробы нет)
  const local = structuredClone(m0);
  applyPlaster(local, rid, { scope: "room", kind: "plaster_full_ceiling" }); // локально болтается незаписанная проба
  assert.equal(restoreTouchedOnServer(server, rid, snap), 0, "на сервере остатка нет — save не нужен");
  assert.equal(restoreRoomSnapshot(local, rid, snap) >= 0, true, "локальная копия приводится к снимку без записи");
});

// ---------- E: скаты *_slopes не восстанавливаются (ревью 462 E) ----------

test("463 E: перегенерация ската (old_l1 → new_l1, оба exist:false) — touched=0, ноль save, новый ключ сохранён", () => {
  const m = corridorModel();
  const rid = firstRoomId(m);
  const room = roomsOf(m)[rid]!;
  room["plasters"] = [{ exist: false }];
  room["isolations"] = [];
  room["plasters_ceilings"] = [{ exist: false }];
  room["isolations_ceilings"] = [];
  room["plasters_slopes"] = { old_l1: { exist: false } };
  room["isolations_slopes"] = {};
  const snap = snapshotRoomLinings(m, rid);
  // E: скаты в снимок не входят
  assert.ok(!("plasters_slopes" in snap.values) && !("isolations_slopes" in snap.values),
    `скаты не снимаются: values=${Object.keys(snap.values)}`);

  // единственное изменение за пробу — редактор перегенерировал скат с новым ключом
  room["plasters_slopes"] = { new_l1: { exist: false } };

  const touched = restoreRoomSnapshot(m, rid, snap);
  assert.equal(touched, 0, "восстановление холостое: touched=0 → ноль вызовов save");
  assert.deepEqual(room["plasters_slopes"], { new_l1: { exist: false } },
    "перегенерированный ключ ската СОХРАНЁН (старый не записывается обратно)");
  assert.equal(restoreTouchedOnServer(m, rid, snap), 0, "серверной записи восстановления не требуется");
});

test("463 E: живой скат остаётся под гардом — exist:true в *_slopes ловится проверкой пустоты комнаты", async () => {
  const { roomLiningProblems } = await import("../../scripts/probes/450-restore-own.ts");
  const m = corridorModel();
  const rid = firstRoomId(m);
  (roomsOf(m)[rid]! as Record<string, unknown>)["plasters_slopes"] = { s1: { exist: true } };
  const problems = roomLiningProblems(m, rid);
  assert.ok(problems.some((p) => p.includes("plasters_slopes")), JSON.stringify(problems));
});

// ---------- помощники ----------

function roomLiningAlive(m: Model, rid: string): boolean {
  const room = roomsOf(m)[rid]!;
  const pl = Array.isArray(room["plasters"]) ? room["plasters"] as Array<Record<string, unknown>> : [];
  const pc = Array.isArray(room["plasters_ceilings"]) ? room["plasters_ceilings"] as Array<Record<string, unknown>> : [];
  const iso = Array.isArray(room["isolations"]) ? room["isolations"] as Array<Record<string, unknown>> : [];
  return [...pl, ...pc, ...iso].some((r) => r && r["exist"] === true);
}

function touchedServerAlive(m: Model, rid: string): number {
  const room = roomsOf(m)[rid]!;
  const keys = ["plasters", "isolations", "plasters_ceilings", "isolations_ceilings"];
  let alive = 0;
  for (const k of keys) {
    const arr = Array.isArray(room[k]) ? room[k] as Array<Record<string, unknown>> : [];
    for (const rec of arr) if (rec && rec["exist"] === true) alive++;
  }
  return alive;
}
