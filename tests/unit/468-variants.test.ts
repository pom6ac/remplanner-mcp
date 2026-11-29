// Этап 468 (P1, часть 1): варианты планировок. Офлайн: парсер перечня
// планировок (синтетическая разметка по селекторам бандла), привязка
// plan_id к объекту, сравнение двух компактных моделей (категории,
// сопоставление по типу+геометрии, неоднозначность → «нет данных»).
import test from "node:test";
import assert from "node:assert/strict";
import {
  parsePlanListing, assertPlanInListing, compareCompactModels, classifyItem,
} from "../../src/variants.ts";
import type { CompactModel, CompactItem, CompactWall } from "../../src/model/compact.ts";

// разметка по классам бандла: #planner_subobjects, .planner_subobjects_listing_item,
// data-floor_id / data-plan_id (бандл читает эти узлы; проба 468-2)
const PAGE = (items: string): string => `<!doctype html><html><body data-plan_id="111111">
<div id="planner_subobjects"><div class="planner_floors">
<div class="planner_subobjects_listing_item" data-floor_id="222222"><span>Этаж 1</span>
<a class="planner_subobjects_listing_item active" data-floor_id="222222" data-plan_id="111111" href="#">Планировка 1</a>
<a class="planner_subobjects_listing_item" data-plan_id="1001799" href="#">Сценарий B</a>
</div></div></div></body></html>`;

test("parsePlanListing: извлекает id/этаж/имя/активность", () => {
  const l = parsePlanListing(PAGE(""));
  assert.equal(l.complete, true);
  assert.equal(l.plans.length, 2);
  assert.deepEqual(
    l.plans.map((p) => [p.plan_id, p.floor_id, p.name, p.active]),
    [
      ["111111", "222222", "Планировка 1", true],
      ["1001799", "222222", "Сценарий B", false],
    ],
  );
});

test("parsePlanListing: без разметки — complete:false (не «пустой список»)", () => {
  const l = parsePlanListing("<html><body>просто страница</body></html>");
  assert.equal(l.complete, false);
  assert.deepEqual(l.plans, []);
});

test("assertPlanInListing: plan в списке — молчит; не в списке — NOT_FOUND", () => {
  const l = parsePlanListing(PAGE(""));
  assertPlanInListing(l, "333333", "111111"); // не бросает
  assert.throws(() => assertPlanInListing(l, "333333", "1"), /не входит в перечень планировок объекта 333333/);
});

test("assertPlanInListing: список не распознан — проверка ничего не доказывает", () => {
  assertPlanInListing({ plans: [], complete: false, partial: false, container_found: false }, "333333", "1"); // не бросает
});

// ---------------------------------------------------------------- сравнение

const item = (site_id: string, name: string, x: number, y: number, extra: Partial<CompactItem> = {}): CompactItem => ({
  id: site_id, site_id, name, x_mm: x, y_mm: y, angle_deg: 0, width_mm: 600, depth_mm: 400, height_mm: 0, ...extra,
});
const wall = (site_id: string, from: [number, number], to: [number, number], material = "a_block", openings: CompactWall["openings"] = []): CompactWall => ({
  id: site_id, site_id, from, to, len_mm: Math.hypot(to[0]! - from[0]!, to[1]! - from[1]!), len_inner_mm: 0,
  thickness_mm: 200, plan: "a", material, openings,
});
const empty = (): CompactModel => ({
  walls: [], rooms: [], items: [], pillars: [], rigels: [], gas_lines: [], pipes: [],
  terrace_borders: [], territory_borders: [], level_holes: [], zone_delimiters: [],
  ceiling_rigels: [], led_strips: [], stripes_light: [], line_strips: [], cables: [],
  cables_socket: [], cables_warm_floor: [], cables_conditioner: [], shields: [],
  warm_floors: [], pipes_warm_floor: [], pipes_conditioner: [], pipes_heat: [],
  pipes_ventilation: [], custom_plans: [], freelines: [], thick_lines: [], free_figures: [],
  pictures: [], wall_moldings: [], wall_niches: [], total_height_mm: 2700,
});
const cat = (rep: ReturnType<typeof compareCompactModels>, c: string) => {
  const x = rep.categories.find((k) => k.category === c);
  assert.ok(x, `нет категории ${c}`);
  return x;
};

test("compare: идентичные модели — ноль отличий", () => {
  const m = empty();
  m.items = [item("a1", "sofa", 1000, 2000), item("a2", "socket", 300, 200)];
  m.walls = [wall("w1", [0, 0], [4000, 0])];
  const rep = compareCompactModels(m, structuredClone(m), { tolerance_mm: 100 });
  assert.equal(rep.summary.total_diffs, 0);
  assert.deepEqual(rep.summary.diff_categories, []);
  assert.equal(cat(rep, "furniture").unchanged, 1);
  assert.equal(cat(rep, "walls").unchanged, 1);
  assert.equal(cat(rep, "electric").unchanged, 1);
});

test("compare: перестановка мебели — moved, совпадение по типу и геометрии, не по id", () => {
  const a = empty();
  a.items = [item("old1", "sofa", 1000, 2000)];
  const b = empty();
  b.items = [item("other_id", "sofa", 1500, 2000)]; // другой id, та же сигнатура, сдвиг 500 мм
  const rep = compareCompactModels(a, b, { tolerance_mm: 100 });
  const f = cat(rep, "furniture");
  assert.equal(f.moved.length, 1);
  assert.equal(f.moved[0]!.distance_mm, 500);
  assert.equal(f.added.length + f.removed.length, 0);
  assert.deepEqual(rep.summary.groups, ["furniture"]);
});

test("compare: далёкий перенос — удаление+добавление (вне радиуса 10×допуск)", () => {
  const a = empty();
  a.items = [item("s1", "sofa", 1000, 2000)];
  const b = empty();
  b.items = [item("s2", "sofa", 1000 + 2500, 2000)];
  const rep = compareCompactModels(a, b, { tolerance_mm: 100 });
  const f = cat(rep, "furniture");
  assert.equal(f.moved.length, 0);
  assert.equal(f.removed.length, 1);
  assert.equal(f.added.length, 1);
});

test("compare: стена и проём — структурные категории, окно не меняет ось стены", () => {
  const a = empty();
  a.walls = [wall("w1", [0, 0], [4000, 0])];
  const b = empty();
  b.walls = [wall("w1", [0, 0], [4000, 0], "a_block", [{ id: "h1", wall: "w1", type: "window", offset_mm: 1000, width_mm: 1200, height_mm: 1500, sill_mm: 0 }])];
  const rep = compareCompactModels(a, b, { tolerance_mm: 100 });
  const w = cat(rep, "walls");
  assert.equal(w.unchanged, 1); // ось стены та же
  assert.equal(w.added.length, 1); // проём window
  assert.deepEqual(rep.summary.diff_categories, ["walls"]);
  assert.deepEqual(rep.summary.groups, ["structure"]);
});

test("compare: неоднозначность — два кандидата в допуске → «нет данных»", () => {
  const a = empty();
  a.items = [item("c1", "chair", 1000, 1000)];
  const b = empty();
  b.items = [item("c2", "chair", 1050, 1000), item("c3", "chair", 950, 1000)]; // оба в допуске 100 мм
  const rep = compareCompactModels(a, b, { tolerance_mm: 100 });
  const f = cat(rep, "furniture");
  // 471 (ревью 469 №7): неоднозначность симметрична — помечены обе стороны
  assert.equal(f.ambiguous.length, 3);
  assert.ok(rep.summary.has_ambiguous);
});

test("compare: симметричные кандидаты — взаимно-ближайшее не сложилось → «нет данных»", () => {
  const a = empty();
  a.items = [item("p1", "chair", 1000, 1000)];
  const b = empty();
  b.items = [item("p2", "chair", 1000, 1600), item("p3", "chair", 1000, 400)]; // оба в радиусе 10×100=1000
  const rep = compareCompactModels(a, b, { tolerance_mm: 100 });
  const f = cat(rep, "furniture");
  // 473 (доп. major 1): спорная связь — «нет данных» для ВСЕХ вершин, в обоих
  // направлениях: добавления/удаления нет
  assert.equal(f.ambiguous.length, 3);
  assert.equal(f.added.length + f.removed.length, 0);
  assert.ok(rep.summary.has_ambiguous);
});

test("compare: категории по типам сущностей (труба — вода, свет, электрика)", () => {
  assert.equal(classifyItem("socket"), "electric");
  assert.equal(classifyItem("light_switch_double"), "electric");
  assert.equal(classifyItem("chandelier_ceiling"), "light");
  assert.equal(classifyItem("radiator_bimetal"), "heating");
  assert.equal(classifyItem("waterspot_sink"), "water");
  assert.equal(classifyItem("sofa"), "furniture");
  assert.equal(classifyItem("dining_table"), "furniture");
});

test("compare: read_only в отчёте, модели не мутируют", () => {
  const a = empty();
  a.items = [item("x1", "sofa", 0, 0)];
  const b = empty();
  b.items = [];
  const aJson = JSON.stringify(a);
  const rep = compareCompactModels(a, b, { tolerance_mm: 50 });
  assert.equal(rep.read_only, true);
  assert.equal(JSON.stringify(a), aJson);
});
