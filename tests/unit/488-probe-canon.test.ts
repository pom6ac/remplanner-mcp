// Этап 488: строгий канон-дифф проб (ревью 487 №10) — допуски производных
// ограничены и путём, и переходом. Тесты отклоняют удаление существующей точки
// проекции, замену пользовательской записи заглушкой и заглушки вне *_slopes.
import test from "node:test";
import assert from "node:assert/strict";
import { canonDiffStrict, isPointLike, isSlopeStub } from "../../scripts/probes/probe-canon.ts";

type AnyRec = Record<string, unknown>;
const stub = { exist: false };

test("488: isSlopeStub/isPointLike — форма", () => {
  assert.equal(isSlopeStub({ exist: false }), true);
  assert.equal(isSlopeStub({ exist: false, x: 1 }), false);
  assert.equal(isSlopeStub({ exist: true }), false);
  assert.equal(isPointLike({ x: 1, y: 2 }), true);
  assert.equal(isPointLike({ x: 1 }), false);
  assert.equal(isPointLike("pt"), false);
});

test("488: появление projection у предмета воды — допуск", () => {
  const a = { items: { W1: { id: "W1", name: "waterspot_cold", pc: { x: 1, y: 1 } } } };
  const b = { items: { W1: { id: "W1", name: "waterspot_cold", pc: { x: 1, y: 1 }, projection: { x: 1.5, y: 2 } } } };
  const d = canonDiffStrict(a, b);
  assert.equal(d.other.length, 0, d.other.join(", "));
  assert.equal(d.projections, 1);
  // у стояка воды тоже
  const a2 = { items: { R1: { id: "R1", name: "water" } } };
  const b2 = { items: { R1: { id: "R1", name: "water", projection: { x: 0, y: 0 } } } };
  assert.equal(canonDiffStrict(a2, b2).projections, 1);
});

test("488: удаление существующей проекции — НЕ допуск (ревью 487 №10)", () => {
  const a = { items: { W1: { id: "W1", name: "waterspot_cold", projection: { x: 1, y: 2 } } } };
  const b = { items: { W1: { id: "W1", name: "waterspot_cold" } } };
  const d = canonDiffStrict(a, b);
  assert.equal(d.projections, 0);
  assert.equal(d.other.length, 1);
});

test("488: замена существующей проекции другой точкой — НЕ допуск", () => {
  const a = { items: { W1: { id: "W1", name: "waterspot_cold", projection: { x: 1, y: 2 } } } };
  const b = { items: { W1: { id: "W1", name: "waterspot_cold", projection: { x: 9, y: 9 } } } };
  const d = canonDiffStrict(a, b);
  assert.equal(d.projections, 0);
  assert.equal(d.other.length, 1);
});

test("488: projection у НЕводного предмета — НЕ допуск", () => {
  const a = { items: { S1: { id: "S1", name: "sofa" } } };
  const b = { items: { S1: { id: "S1", name: "sofa", projection: { x: 1, y: 1 } } } };
  const d = canonDiffStrict(a, b);
  assert.equal(d.projections, 0);
  assert.equal(d.other.length, 1);
});

test("488: появление/исчезновение скатной заглушки в *_slopes — допуск", () => {
  const a = { rooms2: { R1: { plasters_slopes: [] } } };
  const b = { rooms2: { R1: { plasters_slopes: [{ exist: false }] } } };
  const d = canonDiffStrict(a, b);
  assert.equal(d.other.length, 0, d.other.join(", "));
  assert.equal(d.slopes, 1);
  const d2 = canonDiffStrict(b, a);
  assert.equal(d2.other.length, 0, d2.other.join(", "));
  assert.equal(d2.slopes, 1);
});

test("488: замена пользовательской записи заглушкой в *_slopes — НЕ допуск (ревью 487 №10)", () => {
  const a = { rooms2: { R1: { decors_slopes: [{ exist: true, material: "tile" }] } } };
  const b = { rooms2: { R1: { decors_slopes: [{ exist: false }] } } };
  const d = canonDiffStrict(a, b);
  assert.equal(d.slopes, 0);
  assert.equal(d.other.length, 1);
});

test("488: заглушка вне *_slopes — НЕ допуск", () => {
  const a = { rooms2: { R1: { plasters: [] } } };
  const b = { rooms2: { R1: { plasters: [{ exist: false }] } } };
  const d = canonDiffStrict(a, b);
  assert.equal(d.slopes, 0);
  assert.equal(d.other.length, 1);
  // и на корне модели
  const d2 = canonDiffStrict({ x: [] as unknown[] }, { x: [{ exist: false }] });
  assert.equal(d2.slopes, 0);
  assert.equal(d2.other.length, 1);
});

test("488: пользовательская запись вместо заглушки — НЕ допуск", () => {
  const a = { rooms2: { R1: { isolations_slopes: [{ exist: false }] } } };
  const b = { rooms2: { R1: { isolations_slopes: [{ exist: true, material: "roll" }] } } };
  const d = canonDiffStrict(a, b);
  assert.equal(d.slopes, 0);
  assert.equal(d.other.length, 1);
});

test("488: реальное расхождение — other с путём", () => {
  const a = { walls: { W1: { p1: { x: 0, y: 0 } } } } as unknown as AnyRec;
  const b = { walls: { W1: { p1: { x: 5, y: 0 } } } } as unknown as AnyRec;
  const d = canonDiffStrict(a, b);
  assert.equal(d.other.length, 1);
  assert.match(d.other[0]!, /\.p1\.x$/);
});
