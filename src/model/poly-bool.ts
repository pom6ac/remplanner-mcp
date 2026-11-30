// Площади булевых операций над наборами простых многоугольников (этап 499,
// ревью 498 №4а/4б/4в/№7): сверка стяжки сравнивает ОБЪЕДИНЕНИЕ полигонов записей
// материала, обрезанное текущим контуром комнаты, в обе стороны — площадь
// симметрической разности. Сетка выборки (overlapShare) для этого не годится:
// её шаг оставляет узкие зоны без точек (follow-up ревью 498), а объединение
// набора записей сеткой не считается (дубликат зоны удваивал долю).
//
// Реализация — разбиение по горизонтальным событиям (y всех вершин): внутри полосы
// между соседними событиями концы интервалов каждого полигона движутся линейно и
// структура интервалов не меняется, поэтому площадь полосы равна высоте полосы,
// умноженной на длину объединения/пересечения интервалов на её середине. Точно для
// простых (неспиральных, без самопересечений) многоугольников — контуры комнат и
// записи стяжки; направление обхода не важно (чётно-нечётное правило).
import type { Point } from "./types.ts";

const EPS = 1e-9;

/** X-пересечения рёбер полигона с горизонталью y, по возрастанию
 *  (горизонтальные рёбра полосу не пересекают — пропускаются). */
function crossings(poly: Point[], y: number): number[] {
  const xs: number[] = [];
  for (let i = 0; i < poly.length; i++) {
    const p = poly[i]!;
    const q = poly[(i + 1) % poly.length]!;
    if (Math.abs(p.y - q.y) < EPS) continue;
    const t = (y - p.y) / (q.y - p.y);
    if (t < 0 || t > 1) continue;
    xs.push(p.x + t * (q.x - p.x));
  }
  return xs.sort((a, b) => a - b);
}

/** Слитые непересекающиеся интервалы объединения набора полигонов на горизонтали y
 *  (чётно-нечётное правило внутри каждого полигона, затем объединение интервалов). */
function mergedIntervals(polys: Point[][], y: number): Array<[number, number]> {
  const raw: Array<[number, number]> = [];
  for (const poly of polys) {
    if (poly.length < 3) continue;
    const xs = crossings(poly, y);
    for (let k = 0; k + 1 < xs.length; k += 2) raw.push([xs[k]!, xs[k + 1]!]);
  }
  raw.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const out: Array<[number, number]> = [];
  for (const [s, e] of raw) {
    const last = out[out.length - 1];
    if (last && s <= last[1] + EPS) last[1] = Math.max(last[1], e);
    else out.push([s, e]);
  }
  return out;
}

/** Суммарная длина пересечения двух списков слитых интервалов. */
function overlapLen(a: Array<[number, number]>, b: Array<[number, number]>): number {
  let sum = 0;
  let i = 0, j = 0;
  while (i < a.length && j < b.length) {
    const s = Math.max(a[i]![0], b[j]![0]);
    const e = Math.min(a[i]![1], b[j]![1]);
    if (e > s) sum += e - s;
    if (a[i]![1] <= b[j]![1]) i++;
    else j++;
  }
  return sum;
}

/** Y-события (вершины) набора полигонов без близких дубликатов. */
function stripBounds(polys: Point[][]): number[] {
  const ys: number[] = [];
  for (const poly of polys) {
    for (const p of poly) ys.push(p.y);
  }
  ys.sort((a, b) => a - b);
  const out: number[] = [];
  for (const y of ys) {
    if (out.length === 0 || y - out[out.length - 1]! > EPS) out.push(y);
  }
  return out;
}

/** Площадь объединения полигонов двух наборов, см²: area(∪a ∪ ∪b). */
export function unionArea(a: Point[][], b: Point[][]): number {
  const all = [...a, ...b].filter((p) => p.length >= 3);
  if (all.length === 0) return 0;
  const events = stripBounds(all);
  let area = 0;
  for (let i = 0; i + 1 < events.length; i++) {
    const h = events[i + 1]! - events[i]!;
    const merged = mergedIntervals(all, (events[i]! + events[i + 1]!) / 2);
    let len = 0;
    for (const [s, e] of merged) len += e - s;
    area += len * h;
  }
  return area;
}

/** Площадь пересечения объединений двух наборов полигонов, см²: area(∪a ∩ ∪b). */
export function intersectionArea(a: Point[][], b: Point[][]): number {
  const A = a.filter((p) => p.length >= 3);
  const B = b.filter((p) => p.length >= 3);
  if (A.length === 0 || B.length === 0) return 0;
  const events = stripBounds([...A, ...B]);
  let area = 0;
  for (let i = 0; i + 1 < events.length; i++) {
    const h = events[i + 1]! - events[i]!;
    const len = overlapLen(mergedIntervals(A, (events[i]! + events[i + 1]!) / 2), mergedIntervals(B, (events[i]! + events[i + 1]!) / 2));
    area += len * h;
  }
  return area;
}
