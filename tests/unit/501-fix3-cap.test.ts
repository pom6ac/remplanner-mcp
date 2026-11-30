// Этап 501: финальный фикс стяжки по ревью 500 (majors №8–№12).
// №8 — самописный poly-bool.ts заменён обёрткой над polygon-clipping
// (src/model/poly-clip.ts): две косые полосы — пересечение 500, объединение 3500,
// симметрическая разность 3000 (poly-bool возвращал 2000/2000/0).
// №9 — обе площади и пересечение считаются внутри ТЕКУЩЕГО контура комнаты
// (перенос стены: общее пересечение за новым контуром больше не компенсирует
// потерю внутри него).
// №10 — merge: однозначный случай (один материал у источников) сверяет геометрию
// объединённого покрытия; неоднозначный — предупреждение, не молчаливое «0».
// №11 — split: материалы обеих сторон обходятся даже при пустом исходном наборе
// (появление покрытия на пустой исходной комнате — проблема).
// №12 — валидация входа до быстрого пути: «бантик» (самопересечение), менее трёх
// неколлинеарных точек, нулевая площадь, неконечные координаты и непустые
// holes_polygons комнаты дают fail-closed предупреждение «геометрию покрытия
// проверить не удалось», никогда молчаливое «0 проблем»; корректный ноль для
// валидных непересекающихся областей сохранён.
import test from "node:test";
import assert from "node:assert/strict";
import type { Point } from "../../src/model/types.ts";
import { finishCompare } from "../../src/model/finish.ts";
import {
  checkRing, differenceArea, intersectionArea, multipolygonArea, polyDifference,
  unionArea,
} from "../../src/model/poly-clip.ts";

const ROOM100: Point[] = [{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 100 }, { x: 0, y: 100 }];
const LEFT: Point[] = [{ x: 0, y: 0 }, { x: 50, y: 0 }, { x: 50, y: 100 }, { x: 0, y: 100 }];
const RIGHT: Point[] = [{ x: 50, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 100 }, { x: 50, y: 100 }];
const ROOM80: Point[] = [{ x: 0, y: 0 }, { x: 80, y: 0 }, { x: 80, y: 100 }, { x: 0, y: 100 }];
/** Косая полоса A (ревью 500 №8): ширина 20, низ x∈[0,20], верх x∈[40,60]. */
const BAND_A: Point[] = [{ x: 0, y: 0 }, { x: 20, y: 0 }, { x: 60, y: 100 }, { x: 40, y: 100 }];
/** Косая полоса B: низ x∈[40,60], верх x∈[0,20]; пересечение с A — ромб площадью 500. */
const BAND_B: Point[] = [{ x: 40, y: 0 }, { x: 60, y: 0 }, { x: 20, y: 100 }, { x: 0, y: 100 }];
/** «Бантик» — самопересекающийся контур (ревью 500 №12): площадь по shoelace 0. */
const BOWTIE: Point[] = [{ x: 0, y: 0 }, { x: 100, y: 100 }, { x: 0, y: 100 }, { x: 100, y: 0 }];

// ---------- poly-clip: обёртка над polygon-clipping ----------

test("501 №8: две косые полосы — пересечение 500, объединение 3500 (poly-bool давал 2000 и 0)", () => {
  const inter = intersectionArea([BAND_A], [BAND_B]);
  const uni = unionArea([BAND_A], [BAND_B]);
  assert.ok(Math.abs(val(inter, "пересечение косых полос") - 500) < 1e-6, `пересечение 500: ${JSON.stringify(inter)}`);
  assert.ok(Math.abs(val(uni, "объединение косых полос") - 3500) < 1e-6, `объединение 3500: ${JSON.stringify(uni)}`);
  // симметрическая разность 3000: area(A∪B) − area(A∩B)
  const symDiff = val(uni, "объединение") - val(inter, "пересечение");
  assert.ok(Math.abs(symDiff - 3000) < 1e-6, `симметрическая разность 3000: ${symDiff}`);
});

function val(r: { ok: true; value: number } | { ok: false; reason: string }, what: string): number {
  assert.ok(r.ok, `${what}: операция непригодна: ${JSON.stringify(r)}`);
  return r.value;
}

test("501: прежние гарантии 499 — половины, дубликат, вложение, направление обхода", () => {
  assert.ok(Math.abs(val(unionArea([LEFT], [RIGHT]), "половины") - 10000) < 1e-6);
  assert.ok(val(intersectionArea([LEFT], [RIGHT]), "половины ∩") < 1e-6);
  assert.ok(Math.abs(val(unionArea([LEFT], [LEFT]), "дубликат") - 5000) < 1e-6);
  assert.ok(Math.abs(val(unionArea([LEFT], [ROOM100]), "вложение") - 10000) < 1e-6);
  assert.ok(Math.abs(val(intersectionArea([LEFT], [ROOM100]), "вложение ∩") - 5000) < 1e-6);
  const reversed = [...ROOM100].reverse();
  assert.ok(Math.abs(val(unionArea([reversed], [LEFT]), "обход") - 10000) < 1e-6);
});

test("501: difference — вычитание половин и непересекающихся областей", () => {
  const d1 = differenceArea([LEFT], [RIGHT]);
  assert.ok(Math.abs(val(d1, "LEFT−RIGHT") - 5000) < 1e-6, `LEFT−RIGHT = 5000: ${JSON.stringify(d1)}`);
  const d2 = differenceArea([ROOM100], [LEFT]);
  assert.ok(Math.abs(val(d2, "ROOM−LEFT") - 5000) < 1e-6, `ROOM−LEFT = 5000: ${JSON.stringify(d2)}`);
  // корректный ноль для валидных непересекающихся областей (№12)
  const i = intersectionArea([LEFT], [RIGHT]);
  assert.ok(i.ok && i.value === 0, `непересекающиеся валидные области: ${JSON.stringify(i)}`);
});

test("501 №12: checkRing — «бантик», коллинеарные точки, <3 точек, неконечная координата", () => {
  assert.equal(checkRing(BOWTIE).ok, false, "бантик непригоден");
  assert.equal(checkRing([{ x: 0, y: 0 }, { x: 50, y: 0 }, { x: 100, y: 0 }]).ok, false, "три коллинеарные точки");
  assert.equal(checkRing([{ x: 0, y: 0 }, { x: 50, y: 0 }]).ok, false, "меньше 3 точек");
  assert.equal(checkRing([{ x: 0, y: 0 }, { x: NaN, y: 0 }, { x: 50, y: 50 }]).ok, false, "неконечная координата");
  assert.equal(checkRing([{ x: 0, y: 0 }, { x: Infinity, y: 0 }, { x: 50, y: 50 }]).ok, false, "неконечная координата");
});

test("501 №12: checkRing — валидные кольца проходят (замкнутое, с дубликатами, вогнутое, узкое)", () => {
  assert.equal(checkRing(ROOM100).ok, true);
  // замкнутое кольцо (последняя точка = первая) и дубликат подряд — не повреждение
  assert.equal(checkRing([...ROOM100, ROOM100[0]!]).ok, true);
  assert.equal(checkRing([ROOM100[0]!, ROOM100[0]!, ROOM100[1]!, ROOM100[2]!, ROOM100[3]!]).ok, true);
  const lshape: Point[] = [{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 50 }, { x: 50, y: 50 }, { x: 50, y: 100 }, { x: 0, y: 100 }];
  assert.equal(checkRing(lshape).ok, true);
  const strip: Point[] = [{ x: 0, y: 0 }, { x: 1000, y: 0 }, { x: 1000, y: 0.2 }, { x: 0, y: 0.2 }];
  assert.equal(checkRing(strip).ok, true);
});

test("501 №12: checkRing — касание/наложение несоседних рёбер непригодно", () => {
  // «зазубрина»: ребро (0,100)-(50,0) упирается вершиной (50,0) в несоседнее
  // ребро (0,0)-(100,0) — кольцо не простое
  const spike: Point[] = [{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 100 }, { x: 0, y: 100 }, { x: 50, y: 0 }];
  assert.equal(checkRing(spike).ok, false, "вершина на несоседнем ребре");
});

test("501 №12: повреждённый вход не даёт числовой ноль — BoolResult ok:false", () => {
  assert.equal(intersectionArea([BOWTIE], [ROOM100]).ok, false);
  assert.equal(unionArea([BOWTIE], [ROOM100]).ok, false);
  assert.equal(differenceArea([ROOM100], [BOWTIE]).ok, false);
});

// ---------- finishCompare: кейсы ревью 500 ----------

function capEntry(polygon: Point[], type = "cap_wet"): Record<string, unknown> {
  return { exist: true, id: `_cap_${type}`, type, height: 8, finish: 0, polygon, pc: { x: 0, y: 0 }, area_childs: {} };
}

function roomsWith(
  rid: string,
  polygon: Point[],
  caps?: Record<string, unknown>[],
): Record<string, Record<string, unknown>> {
  return { [rid]: { polygon, pc: { x: polygon[0]!.x, y: polygon[0]!.y }, ...(caps ? { caps } : {}) } };
}

test("501 №8 (save): замена косой полосы A на B — потеря и лишнее красятся (finishCompare)", () => {
  const exp = roomsWith("r1", ROOM100, [capEntry(BAND_A)]);
  const got = roomsWith("r1", ROOM100, [capEntry(BAND_B)]);
  const res = finishCompare(exp, got, {}, {}, "save");
  assert.ok(
    res.problems.some((p) => p.includes("потеряна стяжка")),
    `потеря внутри контура красится: ${JSON.stringify(res.problems)}`,
  );
  assert.ok(
    res.problems.some((p) => p.includes("лишняя запись стяжки")),
    `лишнее красится: ${JSON.stringify(res.problems)}`,
  );
  const resRev = finishCompare(got, exp, {}, {}, "save");
  assert.ok(
    resRev.problems.some((p) => p.includes("потеряна стяжка")) && resRev.problems.some((p) => p.includes("лишняя запись стяжки")),
    `обратное направление тоже красится: ${JSON.stringify(resRev.problems)}`,
  );
});

test("501 №9: перенос стены 100→80, запись осталась полосой x=20…100 — потеря 2000 внутри нового контура красится", () => {
  const exp = roomsWith("r1", ROOM100, [capEntry(ROOM100)]);
  const strip: Point[] = [{ x: 20, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 100 }, { x: 20, y: 100 }];
  const got = roomsWith("r1", ROOM80, [capEntry(strip)]);
  const res = finishCompare(exp, got, {}, {}, "normalize");
  assert.ok(
    res.problems.some((p) => p.includes("потеряна стяжка")),
    `потеря внутри нового контура красится: ${JSON.stringify(res.problems)}`,
  );
  // контроль: та же запись, но последовавшая за контуром (x=0…80), — 0 проблем
  const gotOk = roomsWith("r1", ROOM80, [capEntry(ROOM80)]);
  assert.equal(
    finishCompare(exp, gotOk, {}, {}, "normalize").problems.some((p) => p.includes("стяжка")), false,
    "запись, последовавшая за контуром, не красится",
  );
});

test("501 №10: merge двух комнат с одинаковой wet, у результата только прежняя левая — потеря красится", () => {
  const exp = {
    ...roomsWith("r1", LEFT, [capEntry(LEFT)]),
    ...roomsWith("r2", RIGHT, [capEntry(RIGHT)]),
  };
  const got = roomsWith("m1", ROOM100, [capEntry(LEFT)]);
  const res = finishCompare(exp, got, {}, {}, "normalize");
  assert.ok(
    res.problems.some((p) => p.includes("объединённая комната потеряла стяжку")),
    `исчезновение половины покрытия при merge красится: ${JSON.stringify(res.problems)}`,
  );
  // контроль: покрытие на всей объединённой комнате — 0 проблем
  const gotOk = roomsWith("m1", ROOM100, [capEntry(ROOM100)]);
  const resOk = finishCompare(exp, gotOk, {}, {}, "normalize");
  assert.equal(
    resOk.problems.some((p) => p.includes("стяжка")), false,
    `стяжка на всей комнате не красится: ${JSON.stringify(resOk.problems)}`,
  );
});

test("501 №10: merge с разными материалами источников — предупреждение, не молчаливое «0»", () => {
  const exp = {
    ...roomsWith("r1", LEFT, [capEntry(LEFT, "cap_wet")]),
    ...roomsWith("r2", RIGHT, [capEntry(RIGHT, "cap_dry")]),
  };
  const got = roomsWith("m1", ROOM100, [capEntry(LEFT, "cap_wet")]);
  const res = finishCompare(exp, got, {}, {}, "normalize");
  assert.ok(
    res.warnings.some((w) => w.includes("геометрия") && w.includes("не сверяется")),
    `неоднозначный merge предупреждает: ${JSON.stringify(res.warnings)}`,
  );
});

test("501 №11: split пустой исходной комнаты, у левой части появилась wet — проблема", () => {
  const exp = roomsWith("r1", ROOM100);
  const got = {
    ...roomsWith("r1a", LEFT, [capEntry(LEFT)]),
    ...roomsWith("r1b", RIGHT),
  };
  const res = finishCompare(exp, got, {}, {}, "normalize");
  assert.ok(
    res.problems.some((p) => p.includes("получила чужую стяжку")),
    `появление стяжки на пустой исходной красится: ${JSON.stringify(res.problems)}`,
  );
  // контроль: пустые наследники при пустой исходной — 0 проблем и 0 предупреждений
  const gotEmpty = { ...roomsWith("r1a", LEFT), ...roomsWith("r1b", RIGHT) };
  const resEmpty = finishCompare(exp, gotEmpty, {}, {}, "normalize");
  assert.equal(resEmpty.problems.length, 0, `пустые наследники: ${JSON.stringify(resEmpty.problems)}`);
  assert.equal(resEmpty.warnings.length, 0, `пустые наследники без предупреждений: ${JSON.stringify(resEmpty.warnings)}`);
});

test("501 №11: split — чужая стяжка в одной из частей при пустом исходном наборе", () => {
  const exp = roomsWith("r1", ROOM100);
  const got = {
    ...roomsWith("r1a", LEFT),
    ...roomsWith("r1b", RIGHT, [capEntry(RIGHT, "cap_dry")]),
  };
  const res = finishCompare(exp, got, {}, {}, "normalize");
  assert.ok(
    res.problems.some((p) => p.includes("получила чужую стяжку") && p.includes("cap_dry")),
    `чужой материал в части красится: ${JSON.stringify(res.problems)}`,
  );
});

test("501 №12 (save): «бантик» на пустой комнате — предупреждение «не удалось», не «0 проблем»", () => {
  const exp = roomsWith("r1", ROOM100);
  const got = roomsWith("r1", ROOM100, [capEntry(BOWTIE)]);
  const res = finishCompare(exp, got, {}, {}, "save");
  const flagged = res.problems.length + res.warnings.length > 0;
  assert.ok(flagged, `бантик не может давать пустой результат: ${JSON.stringify({ problems: res.problems, warnings: res.warnings })}`);
  assert.ok(
    res.warnings.some((w) => w.includes("геометрию покрытия стяжки проверить не удалось")),
    `есть предупреждение о невозможности проверки: ${JSON.stringify(res.warnings)}`,
  );
});

test("501 №12 (save): три коллинеарные точки — предупреждение «не удалось», не «0 проблем»", () => {
  const exp = roomsWith("r1", ROOM100);
  const got = roomsWith("r1", ROOM100, [capEntry([{ x: 0, y: 0 }, { x: 50, y: 0 }, { x: 100, y: 0 }])]);
  const res = finishCompare(exp, got, {}, {}, "save");
  assert.ok(
    res.warnings.some((w) => w.includes("геометрию покрытия стяжки проверить не удалось")),
    `коллинеарные точки предупреждают: ${JSON.stringify(res.warnings)}`,
  );
});

test("501 №12 (save): нулевая площадь (дважды одна точка и вырожденный треугольник) — предупреждение", () => {
  const exp = roomsWith("r1", ROOM100);
  const got = roomsWith("r1", ROOM100, [capEntry([{ x: 10, y: 10 }, { x: 10, y: 10 }, { x: 10, y: 10 }])]);
  const res = finishCompare(exp, got, {}, {}, "save");
  assert.ok(
    res.warnings.some((w) => w.includes("геометрию покрытия стяжки проверить не удалось")),
    `вырожденная запись предупреждает: ${JSON.stringify(res.warnings)}`,
  );
});

test("501 №12 (save): непустые holes_polygons у результата — предупреждение «не удалось», не «0/0»", () => {
  const exp = roomsWith("r1", ROOM100, [capEntry(ROOM100)]);
  const gotRoom: Record<string, unknown> = {
    polygon: ROOM100,
    pc: { x: 0, y: 0 },
    caps: [capEntry(ROOM100)],
    // внутренний вырез 50×50: геометрическая сверка получает только внешний контур
    holes_polygons: { h1: [{ x: 25, y: 25 }, { x: 75, y: 25 }, { x: 75, y: 75 }, { x: 25, y: 75 }] },
  };
  const got = { r1: gotRoom };
  const res = finishCompare(exp, got, {}, {}, "save");
  assert.equal(
    res.problems.length, 0,
    `одинаковые покрытия не красятся: ${JSON.stringify(res.problems)}`,
  );
  assert.ok(
    res.warnings.some((w) => w.includes("геометрию покрытия стяжки проверить не удалось") && w.includes("holes_polygons")),
    `вырезы предупреждают: ${JSON.stringify(res.warnings)}`,
  );
});

test("501: валидная геометрия без повреждений не даёт предупреждений (корректный ноль)", () => {
  const exp = roomsWith("r1", ROOM100, [capEntry(LEFT)]);
  const got = roomsWith("r1", ROOM100, [capEntry(LEFT)]);
  for (const mode of ["normalize", "save"] as const) {
    const res = finishCompare(exp, got, {}, {}, mode);
    assert.equal(res.problems.length, 0, `${mode}: идентичные модели: ${JSON.stringify(res.problems)}`);
    assert.equal(res.warnings.length, 0, `${mode}: без предупреждений: ${JSON.stringify(res.warnings)}`);
  }
});

test("501 №12: multipolygonArea — внешний контур минус вырезы", () => {
  // polygon-clipping сам строит вырезы: ROOM100 без квадрата 50×50 в углу
  const hole: Point[] = [{ x: 50, y: 50 }, { x: 100, y: 50 }, { x: 100, y: 100 }, { x: 50, y: 100 }];
  const d = polyDifference([ROOM100], [hole]);
  assert.ok(d.ok, `разность пригодна: ${JSON.stringify(d)}`);
  assert.ok(Math.abs(multipolygonArea(d.geom) - 7500) < 1e-6, `L-форма после вычитания: ${JSON.stringify(d)}`);
  assert.equal(multipolygonArea([]), 0);
});
