// Геометрия аудита (мм, X вправо, Y вниз). Чистые функции.
import type { Side } from "./types.ts";

export type Vec = { x: number; y: number };
export type Poly = Vec[];

/** Локальная система предмета: центр, угол (градусы, как angle модели), полуразмеры. */
export type Frame = { cx: number; cy: number; angleDeg: number; hw: number; hd: number };

function rad(deg: number): number {
  return (deg * Math.PI) / 180;
}

/** Локальная точка (u вдоль width, v вдоль depth) → план. */
export function toWorld(f: Frame, u: number, v: number): Vec {
  const a = rad(f.angleDeg);
  const c = Math.cos(a);
  const s = Math.sin(a);
  return { x: f.cx + u * c - v * s, y: f.cy + u * s + v * c };
}

/** Точка плана → локальная система предмета. */
export function toLocal(f: Frame, p: Vec): Vec {
  const a = rad(f.angleDeg);
  const c = Math.cos(a);
  const s = Math.sin(a);
  const dx = p.x - f.cx;
  const dy = p.y - f.cy;
  return { x: dx * c + dy * s, y: -dx * s + dy * c };
}

/** Прямоугольник предмета на плане. */
export function framePoly(f: Frame): Poly {
  return [
    toWorld(f, -f.hw, -f.hd),
    toWorld(f, f.hw, -f.hd),
    toWorld(f, f.hw, f.hd),
    toWorld(f, -f.hw, f.hd),
  ];
}

/** Прямоугольник стены по оси и толщине. */
export function wallPoly(from: [number, number], to: [number, number], thickness: number): Poly {
  const dx = to[0] - from[0];
  const dy = to[1] - from[1];
  const len = Math.hypot(dx, dy);
  if (len === 0) return [];
  const nx = (-dy / len) * (thickness / 2);
  const ny = (dx / len) * (thickness / 2);
  return [
    { x: from[0] + nx, y: from[1] + ny },
    { x: to[0] + nx, y: to[1] + ny },
    { x: to[0] - nx, y: to[1] - ny },
    { x: from[0] - nx, y: from[1] - ny },
  ];
}

/**
 * Пересечение выпуклых многоугольников (метод разделяющей оси). Пустой или
 * вырожденный многоугольник не пересекается ни с чем.
 */
export function polysIntersect(a: Poly, b: Poly): boolean {
  if (a.length < 3 || b.length < 3) return false;
  const axesOf = (p: Poly): Vec[] =>
    p.map((v, i) => {
      const w = p[(i + 1) % p.length]!;
      const ex = w.x - v.x;
      const ey = w.y - v.y;
      const len = Math.hypot(ex, ey);
      return len === 0 ? { x: 0, y: 0 } : { x: -ey / len, y: ex / len };
    });
  for (const ax of [...axesOf(a), ...axesOf(b)]) {
    let aMin = Infinity;
    let aMax = -Infinity;
    let bMin = Infinity;
    let bMax = -Infinity;
    for (const p of a) {
      const d = p.x * ax.x + p.y * ax.y;
      aMin = Math.min(aMin, d);
      aMax = Math.max(aMax, d);
    }
    for (const p of b) {
      const d = p.x * ax.x + p.y * ax.y;
      bMin = Math.min(bMin, d);
      bMax = Math.max(bMax, d);
    }
    if (aMax < bMin || bMax < aMin) return false;
  }
  return true;
}

/**
 * Минимальное расстояние между выпуклыми многоугольниками, мм (ревью 477
 * major №7): пересекающиеся — 0; для непересекающихся — минимум по парам
 * «вершина одного — ребро другого» (для выпуклых контуров точная величина).
 * Пустой или вырожденный многоугольник — Infinity (не сравнивается).
 */
export function polysDistance(a: Poly, b: Poly): number {
  if (a.length < 3 || b.length < 3) return Infinity;
  if (polysIntersect(a, b)) return 0;
  const pointSeg = (p: Vec, q: Vec, r: Vec): number => {
    const ex = r.x - q.x;
    const ey = r.y - q.y;
    const len2 = ex * ex + ey * ey;
    if (len2 === 0) return Math.hypot(p.x - q.x, p.y - q.y);
    const t = Math.max(0, Math.min(1, ((p.x - q.x) * ex + (p.y - q.y) * ey) / len2));
    return Math.hypot(p.x - (q.x + ex * t), p.y - (q.y + ey * t));
  };
  const edge = (poly: Poly, i: number): [Vec, Vec] => [poly[i]!, poly[(i + 1) % poly.length]!];
  let d = Infinity;
  for (let i = 0; i < a.length; i++) {
    for (let j = 0; j < b.length; j++) {
      const [q, r] = edge(b, j);
      d = Math.min(d, pointSeg(a[i]!, q, r));
    }
  }
  for (let i = 0; i < b.length; i++) {
    for (let j = 0; j < a.length; j++) {
      const [q, r] = edge(a, j);
      d = Math.min(d, pointSeg(b[i]!, q, r));
    }
  }
  return d;
}

/**
 * Система стороны side предмета: (lateral, outward) — lateral вдоль грани,
 * outward — наружу от грани. Возвращает функцию «точка плана → (lat, out)»
 * и координату грани по outward, а также полуширину грани по lateral.
 */
export function sideAxes(f: Frame, side: Side): { project: (p: Vec) => { lat: number; out: number }; face: number; half: number; unproject: (lat: number, out: number) => Vec } {
  const map: Record<Side, { lat: (l: Vec) => number; out: (l: Vec) => number; face: number; half: number; back: (lat: number, out: number) => Vec }> = {
    "y+": { lat: (l) => l.x, out: (l) => l.y, face: f.hd, half: f.hw, back: (lat, out) => ({ x: lat, y: out }) },
    "y-": { lat: (l) => l.x, out: (l) => -l.y, face: f.hd, half: f.hw, back: (lat, out) => ({ x: lat, y: -out }) },
    "x+": { lat: (l) => l.y, out: (l) => l.x, face: f.hw, half: f.hd, back: (lat, out) => ({ x: out, y: lat }) },
    "x-": { lat: (l) => l.y, out: (l) => -l.x, face: f.hw, half: f.hd, back: (lat, out) => ({ x: -out, y: lat }) },
  };
  const m = map[side];
  return {
    project: (p) => {
      const l = toLocal(f, p);
      return { lat: m.lat(l), out: m.out(l) };
    },
    face: m.face,
    half: m.half,
    unproject: (lat, out) => {
      const l = m.back(lat, out);
      return toWorld(f, l.x, l.y);
    },
  };
}

/**
 * Зона открытой створки на плане.
 * drop — полоса шириной грани и глубиной leaf.
 * hinged — сектор: полотно длиной leaf от петли (конец грани) поворачивается
 * от закрытого положения (вдоль грани) наружу на angle градусов; дуга
 * аппроксимируется ломаной через ≤ 5° (вписанная ломаная занижает площадь
 * менее чем на 0,1 % радиуса).
 */
export function doorZone(f: Frame, front: Side, swing: "hinged" | "drop", leaf: number, angleDeg: number, hinge: "min" | "max"): Poly {
  const ax = sideAxes(f, front);
  if (swing === "drop") {
    return [
      ax.unproject(-ax.half, ax.face),
      ax.unproject(ax.half, ax.face),
      ax.unproject(ax.half, ax.face + leaf),
      ax.unproject(-ax.half, ax.face + leaf),
    ];
  }
  const hingeLat = hinge === "min" ? -ax.half : ax.half;
  // закрытое полотно идёт от петли к противоположному концу грани
  const dir = hinge === "min" ? 1 : -1;
  const pts: Poly = [ax.unproject(hingeLat, ax.face)];
  const steps = Math.max(2, Math.ceil(angleDeg / 5));
  for (let i = 0; i <= steps; i++) {
    const t = rad((angleDeg * i) / steps);
    const lat = hingeLat + dir * leaf * Math.cos(t);
    const out = ax.face + leaf * Math.sin(t);
    pts.push(ax.unproject(lat, out));
  }
  return pts;
}

/** Отсечение выпуклого многоугольника полуплоскостью k·value(p) ≥ k·c. */
function clipHalf(poly: Poly, value: (p: Vec) => number, c: number, keepGreater: boolean): Poly {
  const out: Poly = [];
  const inside = (p: Vec): boolean => (keepGreater ? value(p) >= c : value(p) <= c);
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i]!;
    const b = poly[(i + 1) % poly.length]!;
    const ia = inside(a);
    const ib = inside(b);
    if (ia) out.push(a);
    if (ia !== ib) {
      const va = value(a);
      const vb = value(b);
      const t = (c - va) / (vb - va);
      out.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
    }
  }
  return out;
}

/**
 * Свободное расстояние от зоны (полоса lateral ∈ [band.from, band.to] —
 * по умолчанию вся грань предмета, outward ≤ edge) до препятствия по
 * направлению outward. Препятствия целиком «за» гранью предмета
 * (outward ≤ face) не учитываются. Возвращает null — препятствие не попадает
 * в полосу прохода; 0 — препятствие заходит в зону.
 */
export function clearanceAhead(
  ax: ReturnType<typeof sideAxes>,
  edge: number,
  obstacle: Poly,
  band?: { from: number; to: number },
): number | null {
  if (obstacle.length < 3) return null;
  const lat = (p: Vec): number => ax.project(p).lat;
  const out = (p: Vec): number => ax.project(p).out;
  // открытая полоса: касание боковой границы (соседний предмет) — не препятствие
  const from = band ? band.from + 1e-6 : -ax.half + 1e-6;
  const to = band ? band.to - 1e-6 : ax.half - 1e-6;
  let clipped = clipHalf(obstacle, lat, from, true);
  clipped = clipHalf(clipped, lat, to, false);
  if (clipped.length < 3) return null;
  let lo = Infinity;
  let hi = -Infinity;
  for (const p of clipped) {
    const o = out(p);
    lo = Math.min(lo, o);
    hi = Math.max(hi, o);
  }
  // препятствие у самого предмета или позади него — не ограничивает проход
  if (hi <= ax.face + 1e-6) return null;
  return Math.max(0, lo - edge);
}
