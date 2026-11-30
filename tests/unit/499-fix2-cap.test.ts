// Этап 499: фикс-2 стяжки по ревью 498 — сверка покрытия в обе стороны.
// Единый подход координатора: для каждой комнаты и материала (тип+толщина+finish)
// строится объединение полигонов покрытия (ожидаемое и фактическое), обрезанное
// ТЕКУЩИМ контуром комнаты; сравнение в обе стороны — площадь симметрической
// разности против допуска (1% площади контура, минимум 1 см²).
// Кейсы ревью 498: №4а — расширение покрытия сверх ожидаемого при том же числе
// записей; №4б — дубликат записи не удваивает покрытие, появление на пустой
// комнате, штатное разбиение на две половины; №4в — split: покрытие части против
// пересечения исходных зон с контуром части (перестановка материалов красится);
// №7 — перенос стены: ожидаемое покрытие внутри нового контура; follow-up — узкая
// зона (полоса 1000×0,2) сверяется без сетки (шаг сетки оставлял её без точек).
// Плюс юнит-тесты операций объединения/пересечения (src/model/poly-bool.ts).
import test from "node:test";
import assert from "node:assert/strict";
import type { Point } from "../../src/model/types.ts";
import { finishCompare } from "../../src/model/finish.ts";
import { unionArea, intersectionArea } from "../../src/model/poly-bool.ts";

// ---------- poly-bool: объединение/пересечение наборов полигонов ----------

const ROOM100: Point[] = [{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 100 }, { x: 0, y: 100 }];
const LEFT: Point[] = [{ x: 0, y: 0 }, { x: 50, y: 0 }, { x: 50, y: 100 }, { x: 0, y: 100 }];
const RIGHT: Point[] = [{ x: 50, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 100 }, { x: 50, y: 100 }];
const MID: Point[] = [{ x: 25, y: 0 }, { x: 75, y: 0 }, { x: 75, y: 100 }, { x: 25, y: 100 }];
/** L-образная (вогнутая) комната 100×100 с вырезом 50×50 в правом верхнем углу. */
const LSHAPE: Point[] = [{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 50 }, { x: 50, y: 50 }, { x: 50, y: 100 }, { x: 0, y: 100 }];

test("499: poly-bool — объединение половин даёт целое, пересечение половин пусто", () => {
  assert.ok(Math.abs(unionArea([LEFT], [RIGHT]) - 10000) < 1e-6);
  assert.ok(intersectionArea([LEFT], [RIGHT]) < 1e-6);
});

test("499: poly-bool — дубликат и вложение не удваивают площадь объединения", () => {
  assert.ok(Math.abs(unionArea([LEFT], [LEFT]) - 5000) < 1e-6);
  assert.ok(Math.abs(unionArea([LEFT], [ROOM100]) - 10000) < 1e-6);
  assert.ok(Math.abs(intersectionArea([LEFT], [ROOM100]) - 5000) < 1e-6);
});

test("499: poly-bool — частичное перекрытие, направление обхода не важно", () => {
  assert.ok(Math.abs(intersectionArea([LEFT], [MID]) - 2500) < 1e-6);
  const reversed = [...ROOM100].reverse();
  assert.ok(Math.abs(intersectionArea([LEFT], [reversed]) - 5000) < 1e-6);
  assert.ok(Math.abs(unionArea([reversed], [LEFT]) - 10000) < 1e-6);
});

test("499: poly-bool — вогнутый многоугольник: площадь, объединение с вырезом", () => {
  assert.ok(Math.abs(unionArea([LSHAPE], []) - 7500) < 1e-6);
  // угол-вырез 50×50 не пересекается с L-формой, прямоугольник нижней половины — да
  const notch: Point[] = [{ x: 50, y: 50 }, { x: 100, y: 50 }, { x: 100, y: 100 }, { x: 50, y: 100 }];
  const bottom: Point[] = [{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 50 }, { x: 0, y: 50 }];
  assert.ok(intersectionArea([LSHAPE], [notch]) < 1e-6, "вырез не пересекается с L-формой");
  assert.ok(Math.abs(intersectionArea([LSHAPE], [bottom]) - 5000) < 1e-6);
  assert.ok(Math.abs(unionArea([LSHAPE], [notch]) - 10000) < 1e-6, "L-форма + вырез = целый квадрат");
});

test("499: poly-bool — узкая полоса 1000×0,2 считается точно (follow-up ревью 498)", () => {
  const strip: Point[] = [{ x: 0, y: 0 }, { x: 1000, y: 0 }, { x: 1000, y: 0.2 }, { x: 0, y: 0.2 }];
  assert.ok(Math.abs(unionArea([strip], []) - 200) < 1e-6);
  assert.ok(Math.abs(intersectionArea([strip], [strip]) - 200) < 1e-6);
  const shifted: Point[] = [{ x: 0, y: 0.1 }, { x: 1000, y: 0.1 }, { x: 1000, y: 0.3 }, { x: 0, y: 0.3 }];
  assert.ok(Math.abs(intersectionArea([strip], [shifted]) - 100) < 1e-6);
});

test("499: poly-bool — разрезанные на полосы записи объединяются в целое", () => {
  const q1: Point[] = [{ x: 0, y: 0 }, { x: 50, y: 0 }, { x: 50, y: 50 }, { x: 0, y: 50 }];
  const q2: Point[] = [{ x: 50, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 50 }, { x: 50, y: 50 }];
  const q3: Point[] = [{ x: 0, y: 50 }, { x: 50, y: 50 }, { x: 50, y: 100 }, { x: 0, y: 100 }];
  const q4: Point[] = [{ x: 50, y: 50 }, { x: 100, y: 50 }, { x: 100, y: 100 }, { x: 50, y: 100 }];
  assert.ok(Math.abs(unionArea([q1, q2, q3], [q4]) - 10000) < 1e-6);
  assert.ok(Math.abs(intersectionArea([q1, q2, q3, q4], [ROOM100]) - 10000) < 1e-6);
});

// ---------- сверка стяжки по покрытию (finishCompare) ----------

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

test("499 №4а (save): wet занял вдвое большую площадь при том же числе записей — проблема", () => {
  const exp = roomsWith("r1", ROOM100, [capEntry(LEFT)]);
  const got = roomsWith("r1", ROOM100, [capEntry(ROOM100)]);
  const res = finishCompare(exp, got, {}, {}, "save");
  assert.ok(
    res.problems.some((p) => p.includes("лишняя запись стяжки") && p.includes("cap_wet")),
    `расширение покрытия красится: ${JSON.stringify(res.problems)}`,
  );
  // потеря знака: обратная задача — запись сжалась с половины... нет, вдвое меньшая зона против целой записи
  const resLost = finishCompare(got, exp, {}, {}, "save");
  assert.ok(
    resLost.problems.some((p) => p.includes("потеряна стяжка")),
    `сжатие покрытия красится: ${JSON.stringify(resLost.problems)}`,
  );
});

test("499 №4б (normalize): дубликат записи на половине не закрывает потерю второй половины — проблема", () => {
  const exp = roomsWith("r1", ROOM100, [capEntry(ROOM100)]);
  const got = roomsWith("r1", ROOM100, [capEntry(LEFT, "cap_wet"), { ...capEntry(LEFT, "cap_wet"), id: "_cap_dup" }]);
  const res = finishCompare(exp, got, {}, {}, "normalize");
  assert.ok(
    res.problems.some((p) => p.includes("потеряна стяжка")),
    `дубликат на половине красится: ${JSON.stringify(res.problems)}`,
  );
});

test("499 №4б (normalize): появление wet на пустой комнате — проблема", () => {
  const exp = roomsWith("r1", ROOM100);
  const got = roomsWith("r1", ROOM100, [capEntry(ROOM100)]);
  for (const mode of ["normalize", "save"] as const) {
    const res = finishCompare(exp, got, {}, {}, mode);
    assert.ok(
      res.problems.some((p) => p.includes("лишняя запись стяжки")),
      `${mode}: появление стяжки на пустой комнате красится: ${JSON.stringify(res.problems)}`,
    );
  }
});

test("499 №4б (normalize): две разные половины одного материала — 0 проблем (штатное зонирование)", () => {
  const exp = roomsWith("r1", ROOM100, [capEntry(ROOM100)]);
  const got = roomsWith("r1", ROOM100, [capEntry(LEFT), { ...capEntry(RIGHT), id: "_cap_r" }]);
  const res = finishCompare(exp, got, {}, {}, "normalize");
  assert.equal(
    res.problems.some((p) => p.includes("стяжка")), false,
    `зонирование не красится: ${JSON.stringify(res.problems)}`,
  );
});

test("499 №4в (split): перестановка wet/dry между наследниками — проблема; корректное наследование — 0", () => {
  const exp = roomsWith("r1", ROOM100, [capEntry(LEFT, "cap_wet"), capEntry(RIGHT, "cap_dry")]);
  // перестановка: левой части досталась dry, правой — wet
  const swapped = {
    ...roomsWith("r1a", LEFT, [capEntry(LEFT, "cap_dry")]),
    ...roomsWith("r1b", RIGHT, [capEntry(RIGHT, "cap_wet")]),
  };
  const resSwapped = finishCompare(exp, swapped, {}, {}, "normalize");
  assert.ok(
    resSwapped.problems.some((p) => p.includes("стяжка")),
    `перестановка материалов при split красится: ${JSON.stringify(resSwapped.problems)}`,
  );
  // корректное наследование: каждой части — её материал
  const correct = {
    ...roomsWith("r1a", LEFT, [capEntry(LEFT, "cap_wet")]),
    ...roomsWith("r1b", RIGHT, [capEntry(RIGHT, "cap_dry")]),
  };
  const resOk = finishCompare(exp, correct, {}, {}, "normalize");
  assert.equal(
    resOk.problems.some((p) => p.includes("стяжка")), false,
    `корректное наследование не красится: ${JSON.stringify(resOk.problems)}`,
  );
});

test("499 №4в (split): часть без стяжки, у которой область ожидаемой зоны пуста, легальна", () => {
  // исходная зона wet — только левая половина; правая часть без стяжки — не потеря
  const exp = roomsWith("r1", ROOM100, [capEntry(LEFT, "cap_wet")]);
  const got = {
    ...roomsWith("r1a", LEFT, [capEntry(LEFT, "cap_wet")]),
    ...roomsWith("r1b", RIGHT),
  };
  const res = finishCompare(exp, got, {}, {}, "normalize");
  assert.equal(
    res.problems.some((p) => p.includes("стяжка")), false,
    `пустая часть без зоны стяжки легальна: ${JSON.stringify(res.problems)}`,
  );
});

test("499 №7: перенос стены 100→80 при wet на всей комнате — 0 проблем; реальная потеря внутри нового контура — проблема", () => {
  const ROOM80: Point[] = [{ x: 0, y: 0 }, { x: 80, y: 0 }, { x: 80, y: 100 }, { x: 0, y: 100 }];
  const exp = roomsWith("r1", ROOM100, [capEntry(ROOM100)]);
  // стяжка следует за комнатой: обе записи покрывают новый контур целиком
  const gotOk = roomsWith("r1", ROOM80, [capEntry(ROOM80)]);
  const resOk = finishCompare(exp, gotOk, {}, {}, "normalize");
  assert.equal(
    resOk.problems.some((p) => p.includes("стяжка")), false,
    `перенос стены без потери не красится: ${JSON.stringify(resOk.problems)}`,
  );
  // запись не последовала за контуром: wet только на 40×100 нового контура — потеря 4000 см²
  const PART80: Point[] = [{ x: 0, y: 0 }, { x: 40, y: 0 }, { x: 40, y: 100 }, { x: 0, y: 100 }];
  const gotLost = roomsWith("r1", ROOM80, [capEntry(PART80)]);
  const resLost = finishCompare(exp, gotLost, {}, {}, "normalize");
  assert.ok(
    resLost.problems.some((p) => p.includes("потеряна стяжка")),
    `потеря покрытия внутри нового контура красится: ${JSON.stringify(resLost.problems)}`,
  );
});

test("499 follow-up: узкая зона 1000×0,2 в комнате 1000×400 — точная копия в save даёт 0 проблем", () => {
  const room: Point[] = [{ x: 0, y: 0 }, { x: 1000, y: 0 }, { x: 1000, y: 400 }, { x: 0, y: 400 }];
  const strip: Point[] = [{ x: 0, y: 0 }, { x: 1000, y: 0 }, { x: 1000, y: 0.2 }, { x: 0, y: 0.2 }];
  const exp = roomsWith("r1", room, [capEntry(strip)]);
  const got = roomsWith("r1", room, [capEntry([...strip].reverse())]);
  const res = finishCompare(exp, got, {}, {}, "save");
  assert.equal(res.problems.length, 0, `узкая зона не красится: ${JSON.stringify(res.problems)}`);
});

test("499: сохраняются прежние гарантии — перестановка материалов между зонами красится в обоих режимах", () => {
  // регресс против 497 №4: полигоны на месте, типы обменяны — покрытие каждого
  // материала теперь в чужой области, симметрическая разность ловит в обе стороны
  const exp = roomsWith("r1", ROOM100, [capEntry(LEFT, "cap_wet"), capEntry(RIGHT, "cap_dry")]);
  const swapped = roomsWith("r1", ROOM100, [capEntry(LEFT, "cap_dry"), capEntry(RIGHT, "cap_wet")]);
  for (const mode of ["normalize", "save"] as const) {
    const res = finishCompare(exp, swapped, {}, {}, mode);
    assert.ok(
      res.problems.some((p) => p.includes("стяжка")),
      `${mode}: перестановка wet/dry красится: ${JSON.stringify(res.problems)}`,
    );
  }
});
