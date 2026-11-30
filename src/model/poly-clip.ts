// Тонкая обёртка над polygon-clipping (этап 501, ревью 500 №8/№12) — замена
// самописного poly-bool.ts: его разбиение по горизонтальным событиям считало
// площади только для простых многоугольников и теряло высоты точек смены
// порядка наклонных рёбер разных записей (две косые полосы: пересечение 500,
// объединение 3500 возвращались как 2000 и 0). polygon-clipping — проверенная
// реализация булевых операций (чистый JS, MIT, без нативного кода).
//
// Fail-closed (№12): перед операцией каждое кольцо проверяется на пригодность —
// конечность координат, минимум 3 неколлинеарные точки (ненулевая площадь),
// простоту (без самопересечений). Непригодный вход — не числовой ноль, а
// результат {ok:false, reason}: вызывающий обязан выдать проблему/предупреждение
// «геометрию покрытия проверить не удалось», никогда молчаливое «0 проблем».
// Корректный ноль сохраняется для валидных непересекающихся областей.
import polygonClipping from "polygon-clipping";
import type { MultiPolygon, Polygon, Ring } from "polygon-clipping";
import type { Point } from "./types.ts";

/** Абсолютный порог площади (см²) ниже которой кольцо считается вырожденным. */
const MIN_AREA = 1e-6;
/** Допуск на совпадение точек/касание рёбер, см (координаты вершин — до 1e-2). */
const EPS = 1e-9;

/** Причина непригодности кольца (для текста «геометрию покрытия проверить не удалось»). */
export type RingCheck = { ok: true } | { ok: false; reason: string };

/** Результат булевой операции: ok=false — вход непригоден, числовой ответ невозможен. */
export type BoolResult = { ok: true; value: number } | { ok: false; reason: string };
/** Результат булевой операции в геометрической форме (мультиполигон polygon-clipping). */
export type GeomResult = { ok: true; geom: MultiPolygon } | { ok: false; reason: string };

function ringAreaAbs(ring: Ring): number {
  let a = 0;
  for (let i = 0; i < ring.length; i++) {
    const p = ring[i]!;
    const q = ring[(i + 1) % ring.length]!;
    a += p[0]! * q[1]! - q[0]! * p[1]!;
  }
  return Math.abs(a) / 2;
}

/** Кольцо без дубликатов подряд идущих точек и замыкающей точки (последняя =
 *  первая), в формате polygon-clipping [x, y]. */
function normalizeRing(poly: Point[]): Ring {
  const out: Array<[number, number]> = [];
  for (const p of poly) {
    const last = out[out.length - 1];
    if (!last || Math.abs(last[0]! - p.x) > EPS || Math.abs(last[1]! - p.y) > EPS) {
      out.push([p.x, p.y]);
    }
  }
  if (out.length > 1) {
    const first = out[0]!, last = out[out.length - 1]!;
    if (Math.abs(first[0]! - last[0]!) <= EPS && Math.abs(first[1]! - last[1]!) <= EPS) out.pop();
  }
  return out;
}

function cross(ox: number, oy: number, ax: number, ay: number, bx: number, by: number): number {
  return (ax - ox) * (by - oy) - (ay - oy) * (bx - ox);
}

/** Пересекаются ли отрезки (включая касание и коллинеарное наложение). */
function segmentsTouch(a1: [number, number], a2: [number, number], b1: [number, number], b2: [number, number]): boolean {
  const d1 = cross(b1[0]!, b1[1]!, b2[0]!, b2[1]!, a1[0]!, a1[1]!);
  const d2 = cross(b1[0]!, b1[1]!, b2[0]!, b2[1]!, a2[0]!, a2[1]!);
  const d3 = cross(a1[0]!, a1[1]!, a2[0]!, a2[1]!, b1[0]!, b1[1]!);
  const d4 = cross(a1[0]!, a1[1]!, a2[0]!, a2[1]!, b2[0]!, b2[1]!);
  if (((d1 > EPS && d2 < -EPS) || (d1 < -EPS && d2 > EPS)) &&
      ((d3 > EPS && d4 < -EPS) || (d3 < -EPS && d4 > EPS))) return true; // честное пересечение
  const onSeg = (p: [number, number], q1: [number, number], q2: [number, number]): boolean => {
    if (Math.abs(cross(q1[0]!, q1[1]!, q2[0]!, q2[1]!, p[0]!, p[1]!)) > EPS) return false;
    return Math.min(q1[0]!, q2[0]!) - EPS <= p[0]! && p[0]! <= Math.max(q1[0]!, q2[0]!) + EPS &&
      Math.min(q1[1]!, q2[1]!) - EPS <= p[1]! && p[1]! <= Math.max(q1[1]!, q2[1]!) + EPS;
  };
  return onSeg(a1, b1, b2) || onSeg(a2, b1, b2) || onSeg(b1, a1, a2) || onSeg(b2, a1, a2);
}

/**
 * Пригодность кольца (№12 ревью 500): конечные координаты, минимум 3 неколлинеарные
 * точки (ненулевая площадь), простота — рёбра без самопересечений и касаний вне
 * соседних. Кольцо из менее чем 3 точек (в т.ч. пустое) — «нет геометрии», для
 * вызывающего это отдельная ветка (сверка по наличию записей без площадей).
 */
export function checkRing(poly: Point[]): RingCheck {
  if (poly.length < 3) return { ok: false, reason: `меньше 3 точек (${poly.length})` };
  for (const p of poly) {
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) return { ok: false, reason: "неконечная координата" };
  }
  const ring = normalizeRing(poly);
  if (ring.length < 3) return { ok: false, reason: `после склейки дубликатов меньше 3 точек (${ring.length})` };
  if (ringAreaAbs(ring) <= MIN_AREA) return { ok: false, reason: "нулевая площадь (коллинеарные точки)" };
  const n = ring.length;
  const adj = (i: number, j: number): boolean => {
    const d = Math.abs(i - j);
    return d === 1 || d === n - 1;
  };
  for (let i = 0; i < n; i++) {
    for (let j = i + 2; j < n; j++) {
      if (adj(i, j)) continue;
      if (segmentsTouch(ring[i]!, ring[(i + 1) % n]!, ring[j]!, ring[(j + 1) % n]!)) {
        return { ok: false, reason: `самопересечение рёбер ${i} и ${j}` };
      }
    }
  }
  return { ok: true };
}

function toGeom(polys: Point[][]): MultiPolygon {
  // каждое кольцо — одноэлементный Polygon (Ring[]) набора-мультиполигона
  return polys.map((p) => [normalizeRing(p)]);
}

/** Все кольца всех наборов пригодны? Возвращает первую найденную причину. */
function firstRingProblem(sets: Point[][][]): string | null {
  for (const set of sets) {
    for (const p of set) {
      const c = checkRing(p);
      if (!c.ok) return c.reason;
    }
  }
  return null;
}

/** Площадь мультиполигона polygon-clipping, см²: внешние кольца минус вырезы. */
export function multipolygonArea(geom: MultiPolygon): number {
  let sum = 0;
  for (const poly of geom) {
    if (poly.length === 0) continue;
    sum += ringAreaAbs(poly[0]!.map((p) => [p[0]!, p[1]!] as [number, number]));
    for (let k = 1; k < poly.length; k++) sum -= ringAreaAbs(poly[k]!.map((p) => [p[0]!, p[1]!] as [number, number]));
  }
  return sum;
}

function run(op: "union" | "intersection" | "difference", sets: Point[][][]): GeomResult {
  if (op === "difference" && sets.length !== 2) return { ok: false, reason: "difference требует 2 набора" };
  const bad = firstRingProblem(sets);
  if (bad) return { ok: false, reason: bad };
  // Пустой набор: пересечение пусто; объединение/разность без клипа — оставшиеся
  // наборы как есть (в polygon-clipping нельзя передать пустую геометрию).
  if (sets.some((s) => s.length === 0)) {
    if (op === "intersection") return { ok: true, geom: [] };
    if (op === "difference") return sets[0]!.length === 0 ? { ok: true, geom: [] } : { ok: true, geom: toGeom(sets[0]!) };
    const out: MultiPolygon = [];
    for (const s of sets) if (s.length > 0) out.push(...toGeom(s));
    return { ok: true, geom: out };
  }
  const geoms = sets.map(toGeom);
  const res = op === "union"
    ? polygonClipping.union(geoms[0]!, ...geoms.slice(1))
    : op === "intersection"
      ? polygonClipping.intersection(geoms[0]!, ...geoms.slice(1))
      : polygonClipping.difference(geoms[0]!, geoms[1]!);
  return { ok: true, geom: normalizeGeom(res) };
}

/** Результат операции — всегда мультиполигон (Polygon → [Polygon]). */
function normalizeGeom(g: Polygon | MultiPolygon): MultiPolygon {
  if (g.length === 0) return [];
  // Polygon = Ring[] (число на третьем уровне), MultiPolygon глубже на один уровень
  return typeof g[0]![0]![0] === "number" ? [g as Polygon] : (g as MultiPolygon);
}


/** Площадь объединения двух наборов полигонов, см²: area(∪a ∪ ∪b). */
export function unionArea(a: Point[][], b: Point[][]): BoolResult {
  const r = run("union", [a, b]);
  return r.ok ? { ok: true, value: multipolygonArea(r.geom) } : r;
}

/** Площадь пересечения объединений наборов полигонов, см²: area(∩ по наборам).
 *  Каждый набор — покрытие (объединение своих полигонов); пересечение берётся
 *  сразу по всем наборам (№9 ревью 500: общее — внутри текущего контура). */
export function intersectionArea(...sets: Point[][][]): BoolResult {
  if (sets.length === 0) return { ok: false, reason: "нет наборов" };
  const r = run("intersection", sets);
  return r.ok ? { ok: true, value: multipolygonArea(r.geom) } : r;
}

/** Площадь разности объединений, см²: area(∪a − ∪b). */
export function differenceArea(a: Point[][], b: Point[][]): BoolResult {
  const r = run("difference", [a, b]);
  return r.ok ? { ok: true, value: multipolygonArea(r.geom) } : r;
}

/** Геометрия объединения двух наборов полигонов (для тестов и сложных сверок). */
export function polyUnion(a: Point[][], b: Point[][]): GeomResult {
  return run("union", [a, b]);
}

/** Геометрия пересечения наборов полигонов. */
export function polyIntersection(...sets: Point[][][]): GeomResult {
  return run("intersection", sets);
}

/** Геометрия разности объединений наборов. */
export function polyDifference(a: Point[][], b: Point[][]): GeomResult {
  return run("difference", [a, b]);
}
