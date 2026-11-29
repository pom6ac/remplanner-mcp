// Этап 468 (P1, часть 2): межлистовая координация — офлайн на синтетике.
// Пороги только из профиля: не задан → unknown; пересечение на виде сверху —
// ручная сверка в разрезе (unknown, section manual); исходная модель не мутирует.
import test from "node:test";
import assert from "node:assert/strict";
import { coordinationCheck, type CoordinationProfile, type CoordinationReport } from "../../src/audit/coordination.ts";
import type { AuditResult } from "../../src/audit/types.ts";

// Сырая модель (СМ) как в .plan: минимальный набор полей редактора.
type RawItem = Record<string, unknown>;
type RawWall = Record<string, unknown>;

function wall(id: string, p1: [number, number], p2: [number, number], holes: RawItem = {}, depth = 20): RawWall {
  return { id, plan: "a", role: "wall", child: 0, archive: 0, demount: 0, depth, height: 270, p1: { x: p1[0], y: p1[1] }, p2: { x: p2[0], y: p2[1] }, material: "a_block", holes };
}

function item(id: string, name: string, x: number, y: number, extra: RawItem = {}): RawItem {
  return { id, name, pc: { x, y }, angle: 0, width: 60, height: 40, self_height: 90, plan: { furniture: 1 }, ...extra };
}

function baseModel(items: RawItem[], walls: RawWall[] = [], extra: RawItem = {}): Record<string, unknown> {
  return {
    v: 3, id: "0", plan_id: "0",
    walls: Object.fromEntries(walls.map((w) => [w.id as string, w])),
    items: Object.fromEntries(items.map((i) => [i.id as string, i])),
    pillars: {}, pipes: {}, total_height: 270, final: true,
    rooms2: {
      kit: { polygon: [{ x: 0, y: 0 }, { x: 400, y: 0 }, { x: 400, y: 300 }, { x: 0, y: 300 }], area: 11.25, zones: [{ name: "Кухня" }] },
      bath: { polygon: [{ x: 400, y: 0 }, { x: 600, y: 0 }, { x: 600, y: 300 }, { x: 400, y: 300 }], area: 5.7, zones: [{ name: "Санузел" }] },
    },
    ...extra,
  };
}

const FULL: CoordinationProfile = {
  id: "full",
  label: "полный профиль (тестовые пороги)",
  appliance: { socket_radius_mm: 1000, water_radius_mm: 1000, drain_radius_mm: 1000 },
  furniture: { overlap_margin_mm: 0 },
  climate: { socket_radius_mm: 1000, drain_radius_mm: 1000 },
  floor_levels: { max_diff_mm: 20 },
};

function run(model: unknown, profile: CoordinationProfile = FULL, survey?: unknown): CoordinationReport {
  return coordinationCheck({ model, profile, ...(survey !== undefined ? { survey } : {}) });
}
const get = (rep: CoordinationReport, key: string): AuditResult => {
  const r = rep.results.find((x) => x.key === key);
  assert.ok(r, `нет результата ${key}; есть: ${rep.results.map((x) => x.key).join(", ")}`);
  return r;
};

test("координация: техника — розетка и вода рядом → pass; слива в модели нет → unknown", () => {
  const m = baseModel([
    item("pmm1", "dishwasher_built_in", 100, 100),
    item("s1", "socket", 150, 100, { plan: { sockets: 1 } }),
    item("w1", "waterspot_sink", 130, 100, { plan: { santeh: 1 } }),
  ]);
  const rep = run(m);
  assert.equal(get(rep, "coord.appliance.pmm1.power").status, "pass");
  assert.equal(get(rep, "coord.appliance.pmm1.water").status, "pass");
  // 473 (ревью №9): водорозетка — не слив; соседняя мойка — не точка слива.
  // Точек слива в модели нет — отсутствие не доказано → unknown, не pass
  const drain = get(rep, "coord.appliance.pmm1.drain");
  assert.equal(drain.status, "unknown");
  assert.match(drain.explanation, /нет ни одного источника|не доказано/);
});

test("координация: розетки есть в модели, но далеко от ПММ → conflict", () => {
  const m = baseModel([
    item("pmm1", "dishwasher_built_in", 100, 100),
    item("s1", "socket", 500, 100, { plan: { sockets: 1 } }),
    item("w1", "waterspot_sink", 110, 100, { plan: { santeh: 1 } }),
  ]);
  const rep = run(m, { ...FULL, appliance: { socket_radius_mm: 200, water_radius_mm: 1000, drain_radius_mm: 1000 } });
  assert.equal(get(rep, "coord.appliance.pmm1.power").status, "conflict");
});

test("координация: порог не задан → unknown (не pass)", () => {
  const m = baseModel([item("pmm1", "dishwasher_built_in", 100, 100)]);
  const rep = run(m, { id: "no-th", label: "без порогов" });
  assert.equal(get(rep, "coord.appliance.pmm1.power").status, "unknown");
  assert.equal(get(rep, "coord.appliance.pmm1.water").status, "unknown");
  assert.equal(get(rep, "coord.appliance.pmm1.drain").status, "unknown");
  assert.ok(get(rep, "coord.appliance.pmm1.power").needs.length > 0);
});

test("координация: лист электрики пуст → unknown, а не conflict", () => {
  const m = baseModel([item("pmm1", "dishwasher_built_in", 100, 100)]);
  const rep = run(m);
  const r = get(rep, "coord.appliance.pmm1.power");
  assert.equal(r.status, "unknown");
  assert.match(r.explanation, /лист может быть не нарисован|нет ни одной розетки/);
});

test("координация: газовая плита — питание не применимо; топливо неизвестно — unknown", () => {
  const gas = baseModel([item("st1", "stove_gas_4", 100, 100)]);
  assert.equal(get(run(gas), "coord.appliance.st1.power").status, "not_applicable");
  const unknown = baseModel([item("st2", "stove_4", 100, 100)]);
  assert.equal(get(run(unknown), "coord.appliance.st2.power").status, "unknown");
});

test("координация: мебель перекрывает розетку на виде сверху → unknown + ручная сверка", () => {
  const m = baseModel([
    item("sofa1", "sofa", 200, 150, { width: 200, height: 90 }),
    item("s1", "socket", 210, 150, { plan: { sockets: 1 } }),
  ]);
  const rep = run(m);
  const r = get(rep, "coord.furniture.overlap.s1");
  assert.equal(r.status, "unknown");
  assert.equal(r.section, "manual");
  assert.match(r.explanation, /ручная сверка в разрезе/);
  assert.match(r.explanation, /не доказанная коллизия|не доказанная/);
});

test("координация: розетка вне мебели → pass (сводная запись)", () => {
  const m = baseModel([
    item("sofa1", "sofa", 200, 150, { width: 200, height: 90 }),
    item("s1", "socket", 450, 150, { plan: { sockets: 1 } }),
  ]);
  const rep = run(m);
  assert.equal(get(rep, "coord.furniture.sockets_clear").status, "pass");
});

test("координация: свет на потолочной закладной → unknown (вид сверху); высоты против total_height", () => {
  const m = baseModel(
    [item("lamp1", "chandelier", 200, 150, { plan: { light: 1 } })],
    [],
    {
      total_height: 270,
      rooms2: {
        kit: {
          polygon: [{ x: 0, y: 0 }, { x: 400, y: 0 }, { x: 400, y: 300 }, { x: 0, y: 300 }], area: 11.25, zones: [{ name: "Кухня" }],
          rigels: { r1: { id: "r1", p1: { x: 150, y: 150 }, p2: { x: 250, y: 150 }, width: 10, ceiling_type: "gypsum", polygon: [] } },
        },
        bath: { polygon: [{ x: 400, y: 0 }, { x: 600, y: 0 }, { x: 600, y: 300 }, { x: 400, y: 300 }], area: 5.7, zones: [{ name: "Санузел" }] },
      },
    },
  );
  const rep = run(m);
  const r = get(rep, "coord.light.rigel.lamp1");
  assert.equal(r.status, "unknown");
  assert.equal(r.section, "manual");
  assert.equal(get(rep, "coord.light.height").status, "unknown");
});

test("координация: светильник выше потолка → conflict", () => {
  const m = baseModel([item("lamp1", "pendant_lamp", 200, 150, { plan: { light: 1 }, over_floor: { value: 290 } })], [], { total_height: 270 });
  const rep = run(m);
  assert.equal(get(rep, "coord.light.height").status, "conflict");
});

test("координация: кондиционер — дренаж подключён → pass; без труб — unknown; сервис — manual unknown", () => {
  const withDrain = baseModel(
    [item("cond1", "conditioner", 100, 100, { plan: { conditioners: 1 } })],
    [],
    {
      pipes_conditioner: {
        pd1: {
          id: "pd1", type: "conditioner_drainage", length: 1.5,
          vertexes: [
            { id: "cond1", point: { x: 100, y: 100 }, type: "conditioner" },
            { id: "nd1", point: { x: 160, y: 100 }, type: "node" },
          ],
          matrix: [[null, { length: 1 }], [{ length: 1 }, null]],
          items: { cond1: "conditioner", nd1: "node" },
        },
      },
    },
  );
  const rep = run(withDrain);
  assert.equal(get(rep, "coord.climate.cond1.drain").status, "pass");
  assert.equal(get(rep, "coord.climate.cond1.service").status, "unknown");
  assert.equal(get(rep, "coord.climate.cond1.service").section, "manual");
  const noDrain = baseModel([item("cond1", "conditioner", 100, 100, { plan: { conditioners: 1 } })]);
  assert.equal(get(run(noDrain), "coord.climate.cond1.drain").status, "unknown");
});

test("координация: перепад ЧП через дверь — pass/conflict/unknown по профилю и обмеру", () => {
  const doorHole = { d1: { id: "d1", plan: "a", type: "single", group: "doors", pc: { x: 400, y: 150 }, width: 80, height: 200, depth: 4 } };
  const walls = [wall("w1", [400, 0], [400, 300], doorHole)];
  const model = baseModel([], walls);
  const ff = (id: string, element: string, value_mm: number): unknown => ({ kind: "finish_floor_level", id, source: "проект пола", date: "2026-11-01", element, value_mm, datum: "плита", state: "finish" });
  const surveyOk = { id: "s", entries: [ff("ff1", "kit", 0), ff("ff2", "bath", 10)] };
  // согласованные отметки, перепад 10 мм: допуск 20 → pass, допуск 5 → conflict
  assert.equal(get(run(model, { ...FULL, floor_levels: { max_diff_mm: 20 } }, surveyOk), "coord.floor_levels.bath|kit").status, "pass");
  assert.equal(get(run(model, { ...FULL, floor_levels: { max_diff_mm: 5 } }, surveyOk), "coord.floor_levels.bath|kit").status, "conflict");
  // противоречащие чистовые отметки одной комнаты → unknown с запросом
  const surveyConflict = { id: "s", entries: [ff("ff1", "kit", 0), ff("ff2", "bath", 10), ff("ff3", "bath", 45)] };
  assert.equal(get(run(model, FULL, surveyConflict), "coord.floor_levels.bath|kit").status, "unknown");
  // нет отметок → unknown с запросом
  assert.equal(get(run(model, FULL), "coord.floor_levels.bath|kit").status, "unknown");
  // порог не задан → unknown
  assert.equal(get(run(model, { id: "no", label: "x" }, surveyOk), "coord.floor_levels.thresholds").status, "unknown");
});

test("координация: read_only, сводка статусов, модель не мутирует", () => {
  const m = baseModel([item("pmm1", "dishwasher_built_in", 100, 100)]);
  const json = JSON.stringify(m);
  const rep = run(m);
  assert.equal(rep.read_only, true);
  assert.equal(JSON.stringify(m), json);
  const total = Object.values(rep.summary).reduce((s, v) => s + v, 0);
  assert.equal(total, rep.results.length);
});
