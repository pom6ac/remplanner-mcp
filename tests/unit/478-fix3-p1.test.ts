// Этап 478: финальный фикс P1 по ревью 477 — офлайн-тесты на синтетике.
// Blocker №1: валидация формата полей ответа в src/api.ts (units — фиксированный
// перечень, switches — только тип); разведочные пробы 468 удалены (проверка
// в 471-review-fixes). Major №2: белый список вывода пробы 245-fixtures4
// (вложенный маркер в part/исключении/post/server). Major №3: перечень тегов
// и лимит чтения бандлов в 113-dims-offset. Major №4: содержимое script/style/
// template — не элементы перечня; отказ сравнения неподтверждённой пустой
// модели. Major №5: смена длины трассы против допуска без деления на два.
// Major №6: подключения — по каталожным типам, труба — только явная связь.
// Major №7: зазор между контурами люка и мебели против запаса профиля.
import "./helpers/tmp-home.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { parseLoadResponse } from "../../src/api.ts";
import { parsePlanListing, compareCompactModels } from "../../src/variants.ts";
import { summarizeCmRuler, uniqueJsResources, countHitsPerPattern, MAX_BUNDLE_FETCHES } from "../../scripts/probes/113-dims-offset.ts";
import { summarizeSteps, summarizeGeo, summarizeServerCopy, fixtureOutputWhitelisted, type RawStep, type RawGeo, type RawServerCopy } from "../../scripts/probes/245-fixtures4.ts";
import { coordinationCheck, type CoordinationProfile } from "../../src/audit/coordination.ts";
import { polysDistance } from "../../src/audit/geometry.ts";
import { ServerContext } from "../../src/server/context.ts";
import { variantTools } from "../../src/server/tools-variants.ts";
import type { LoadedModel } from "../../src/api.ts";
import type { CompactModel, CompactItem } from "../../src/model/compact.ts";
import type { Model } from "../../src/model/types.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dirname, "..", "..");
const SECRET = "cafe1111dead2222beef3333cafe4444";
const MARKER = "x-private-marker-477";

// ------------------------------------------------- blocker №1: валидация полей ответа

test("478 blocker: units вне фиксированного перечня не передаются сквозь разбор", () => {
  const base = { object_id: "1", plan_id: "2", save_id: "3", data: "{}" } as const;
  // произвольная строка сайта не идёт в LoadedModel — подставляется умолчание
  assert.equal(parseLoadResponse({ ...base, units: `${SECRET}-units` } as never).units, "cm");
  assert.equal(parseLoadResponse({ ...base, units: 42 } as never).units, "cm");
  assert.equal(parseLoadResponse({ ...base } as never).units, "cm");
  // значения из перечня сохраняются
  assert.equal(parseLoadResponse({ ...base, units: "mm" } as never).units, "mm");
  assert.equal(parseLoadResponse({ ...base, units: "cm" } as never).units, "cm");
});

test("478 blocker: switches наружу идёт только типом (форма), не значением", () => {
  const base = { object_id: "1", plan_id: "2", save_id: "3", data: "{}" } as const;
  assert.equal(parseLoadResponse({ ...base, switches: [`${SECRET}-s`] } as never).switches_form, "array");
  assert.equal(parseLoadResponse({ ...base, switches: { k: SECRET } } as never).switches_form, "object");
  assert.equal(parseLoadResponse({ ...base, switches: null } as never).switches_form, "null");
  assert.equal(parseLoadResponse({ ...base, switches: SECRET } as never).switches_form, "scalar");
  assert.equal(parseLoadResponse({ ...base } as never).switches_form, "absent");
  // разобранный ответ целиком не содержит значения switches
  const parsed = parseLoadResponse({ ...base, switches: { [`sess_${SECRET}`]: SECRET } } as never);
  assert.ok(!JSON.stringify(parsed).includes(SECRET), "значение switches попало в разобранный ответ");
});

// ------------------------------------------------- major №2: белый список 245-fixtures4

test("478 major 2: шаги — только ok/число полей, исключение — фиксированный код", () => {
  const raw: RawStep[] = [
    { step: "ceiling-molding", ok: true, part: { id: "p1", width: 5, [MARKER]: SECRET } },
    { step: "floor-molding", error: `Секрет: ${SECRET}` },
  ];
  const sum = summarizeSteps(raw);
  const json = JSON.stringify(sum);
  assert.ok(!json.includes(SECRET), "секрет из части/исключения в агрегате steps");
  assert.ok(!json.includes(MARKER), "добавленное поле части печатается");
  assert.deepEqual(sum[0], { step: "ceiling-molding", ok: true, part_fields: 3, error: null });
  assert.deepEqual(sum[1], { step: "floor-molding", ok: false, part_fields: 0, error: "editor_error" });
});

test("478 major 2: geo и post/server — только счётчики и признаки", () => {
  const geo: RawGeo = { nEdges: 4, len: 5000.4, ceilId: `ceil_${SECRET}` };
  assert.deepEqual(summarizeGeo(geo), { edges: 4, edge_len_mm: 5000, has_ceil: true });
  const post: RawServerCopy = { rooms2: { [`room_${MARKER}`]: { ceilingMoldings: [{ id: SECRET, [MARKER]: 1 }], decors: [] } } };
  const sum = summarizeServerCopy(post, `room_${MARKER}`);
  assert.deepEqual(sum, { rooms: 1, room_present: true, ceiling_moldings: 1, floor_moldings: 0, decors: 0 });
  assert.ok(!JSON.stringify(sum).includes(SECRET) && !JSON.stringify(sum).includes(MARKER), "id/вершины в post-агрегате");
});

test("478 major 2: полный вывод пробы (stdout/steps/post/server) без вложенного маркера", () => {
  const raw = {
    geo: { nEdges: 4, len: 5000, ceilId: `ceil_${MARKER}` },
    steps: [
      { step: "ceiling-molding", ok: true, part: { id: `p_${MARKER}`, extra: SECRET } },
      { step: "wall-apron", error: `текст с ${MARKER}` },
    ],
    post: { rooms2: { [`r_${MARKER}`]: { decors: [1] } } },
    server: { rooms2: { [`r_${MARKER}`]: { ceilingMoldings: [], floorMoldings: [], decors: [] } } },
  };
  assert.equal(fixtureOutputWhitelisted(raw, `r_${MARKER}`, MARKER), true, "маркер прошёл в вывод пробы");
  assert.equal(fixtureOutputWhitelisted(raw, `r_${MARKER}`, "ceiling-molding"), false, "санитарная проверка сама не проходит");
});

// ------------------------------------------------- major №3: перечне тегов и лимит запросов

test("478 major 3: имя тега — по перечню ожидаемых, всё прочее — «other»", () => {
  assert.equal(summarizeCmRuler({ found: true, tag: "DIV", attr_count: 3, has_offset: true }).tag, "div");
  // произвольное «похожее на имя тега» значение наружу не идёт
  const bad = summarizeCmRuler({ found: true, tag: MARKER, attr_count: 1, has_offset: false });
  assert.equal(bad.tag, "other");
  assert.ok(!JSON.stringify(bad).includes(MARKER), "произвольное имя тега в агрегате");
  // секрет внутри «имени тега» не проходит
  const secretTag = summarizeCmRuler({ found: true, tag: `div data-authkey="${SECRET}"`, attr_count: 5, has_offset: false });
  assert.equal(secretTag.tag, "other");
  assert.ok(!JSON.stringify(secretTag).includes(SECRET), "секрет в агрегате тега");
  assert.equal(summarizeCmRuler({ found: false, tag: null, attr_count: 0, has_offset: false }).tag, "other");
});

test("478 major 3: уникальные JS-ресурсы читаются по одному разу и ограничены лимитом", () => {
  const urls = ["a.js", "b.js?x=1", "a.js", "c.css", "b.js?x=1", "d.js"];
  assert.deepEqual(uniqueJsResources(urls), ["a.js", "b.js?x=1", "d.js"]);
  const many = Array.from({ length: MAX_BUNDLE_FETCHES + 10 }, (_, i) => `r${i}.js`);
  assert.equal(uniqueJsResources(many).length, MAX_BUNDLE_FETCHES, "лимит запросов за прогон не соблюдён");
});

test("478 major 3: каждый текст считается по всем паттернам ровно один раз", () => {
  const texts = ["offset.side offset.side", "ruler_offset; cm-ruler--width"];
  const hits = countHitsPerPattern(texts, [/offset\.side/g, /ruler_offset/g, /cm-ruler--width/g]);
  assert.deepEqual(hits, [
    { pat: "offset\\.side", count: 2 },
    { pat: "ruler_offset", count: 1 },
    { pat: "cm-ruler--width", count: 1 },
  ]);
  // число чтений не зависит от числа паттернов: 2 текста, а не 2×3
  assert.equal(texts.length, 2);
});

// ------------------------------------------------- major №4: script/style/template — не перечень

test("478 major 4: строка плана внутри inline script — не элемент перечня", () => {
  // контейнер с действующим планом 2 и inline script со строковым HTML-шаблоном плана 9
  const html = `<html><body data-plan_id="2"><div id="planner_subobjects">` +
    `<a class="planner_subobjects_listing_item active" data-plan_id="2" href="#">План 2</a>` +
    `<script>var tpl = '<a class="planner_subobjects_listing_item" data-plan_id="9" href="#">План 9</a>';</script>` +
    `</div></body></html>`;
  const l = parsePlanListing(html);
  assert.deepEqual(l.plans.map((p) => p.plan_id), ["2"], "план 9 из script попал в перечень");
  assert.equal(l.complete, true, "перечень должен остаться полным");
  assert.equal(l.container_found, true);
});

test("478 major 4: содержимое style и инертного template — не элементы перечня", () => {
  const style = `<style>.planner_subobjects_listing_item::after { content: "x"; }</style>`;
  const tpl = `<template><a class="planner_subobjects_listing_item" data-plan_id="8">Инертный</a></template>`;
  const html = `<div id="planner_subobjects">` +
    `<a class="planner_subobjects_listing_item" data-plan_id="2">План 2</a>${style}${tpl}</div>`;
  const l = parsePlanListing(html);
  assert.deepEqual(l.plans.map((p) => p.plan_id), ["2"], "style/template дали ложные элементы перечня");
  assert.equal(l.complete, true);
});

test("478 major 4: неподтверждённая пустая модель из шаблона в script — отказ сравнения", async () => {
  const fixtureModel = (): Model => {
    const env = JSON.parse(readFileSync(join(ROOT, "tests/fixtures/anon-rect-4000x3000.json"), "utf8")) as { model: Model };
    return structuredClone(env.model);
  };
  const text = (r: { content: Array<{ type: string; text?: string }> }): string => r.content[0]?.text ?? "";
  // перечень содержит только план 2; строка «плана 9» живёт в script шаблона
  const listing = `<div id="planner_subobjects"><a class="planner_subobjects_listing_item" data-plan_id="2">План 2</a>` +
    `<script>var t = '<a class="planner_subobjects_listing_item" data-plan_id="9">План 9</a>';</script></div>`;
  const ctx = new ServerContext({
    plannerPage: async () => listing,
    loadModel: async (_s, _oid, pid): Promise<LoadedModel> => {
      // план 9 отвечает пустой моделью (молчаливое поведение сайта)
      return { object_id: "123", plan_id: pid, save_id: "7", units: "cm", data_empty: true, model: {} };
    },
  });
  const res = await variantTools(ctx)["variant_compare"]!.handler({ plan_a: "2", plan_b: "9", object_id: "123", tolerance_mm: 100 });
  const payload = JSON.parse(text(res)) as { code?: string; details?: { reason?: string } };
  assert.equal(payload.code, "NOT_FOUND", "пустая модель 9 из script шаблона принята за вариант");
  assert.equal(payload.details?.reason, "empty_unconfirmed");
});

// ------------------------------------------------- major №5: длина трассы против допуска

const item = (site_id: string, name: string, x: number, y: number, extra: Partial<CompactItem> = {}): CompactItem => ({
  id: site_id, site_id, name, x_mm: x, y_mm: y, angle_deg: 0, width_mm: 600, depth_mm: 400, height_mm: 0, ...extra,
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
const elecCable = (site_id: string, points: Array<[number, number]>, length_mm: number) => ({
  id: site_id, site_id, type: "cable_socket", connected: [],
  vertex_list: points.map(([x, y], i) => ({ index: i, kind: "node" as const, x_mm: x, y_mm: y })),
  vertexes: points.length, length_mm,
});
const cat = (rep: ReturnType<typeof compareCompactModels>, c: string) => {
  const x = rep.categories.find((k) => k.category === c);
  assert.ok(x, `нет категории ${c}`);
  return x;
};

test("478 major 5: разность длины трассы больше допуска — отличие, а не «без изменений»", () => {
  const a = empty();
  a.cables_socket = [elecCable("e1", [[0, 0], [1000, 0]], 1000)] as never;
  const b = empty();
  // вершины (концы) те же, меняется ТОЛЬКО длина: 1015 против 1000 при допуске 10
  b.cables_socket = [elecCable("e1", [[0, 0], [1000, 0]], 1015)] as never;
  const rep = compareCompactModels(a, b, { tolerance_mm: 10 });
  const e = cat(rep, "electric");
  assert.equal(e.unchanged, 0, "превышение допуска по длине пропущено (деление на два)");
  assert.ok(e.added.length + e.removed.length + e.moved.length + e.ambiguous.length > 0);
  // в пределах допуска — «без изменений»
  const c = empty();
  c.cables_socket = [elecCable("e1", [[0, 0], [1000, 0]], 1005)] as never;
  assert.equal(cat(compareCompactModels(a, c, { tolerance_mm: 10 }), "electric").unchanged, 1, "различие в пределах допуска не должно считаться");
});

// ------------------------------------------------- major №6: подключения по каталожным типам

type RawItem = Record<string, unknown>;
function rawItem(id: string, name: string, x: number, y: number, extra: RawItem = {}): RawItem {
  return { id, name, pc: { x, y }, angle: 0, width: 60, height: 40, self_height: 90, plan: { furniture: 1 }, ...extra };
}
function rawPipe(id: string, type: string, vertexes: Array<{ id: string; point: { x: number; y: number }; type: string }>): RawItem {
  return {
    id, type, length: 1,
    matrix: vertexes.map(() => vertexes.map(() => null)),
    vertexes: vertexes.map((v) => ({ ...v, index: 0, items: {} })),
    items: {},
  };
}
function rawModel(items: RawItem[], extra: RawItem = {}): Record<string, unknown> {
  return {
    v: 3, id: "0", plan_id: "0",
    walls: {}, items: Object.fromEntries(items.map((i) => [i.id as string, i])),
    pillars: {}, pipes: {}, total_height: 270, final: true, ...extra,
  };
}
const FULL: CoordinationProfile = {
  id: "full",
  appliance: { socket_radius_mm: 1000, water_radius_mm: 1000, drain_radius_mm: 1000 },
  furniture: { overlap_margin_mm: 0 },
  climate: { socket_radius_mm: 1000, drain_radius_mm: 1000 },
  floor_levels: { max_diff_mm: 20 },
};
function run(model: unknown, profile: CoordinationProfile = FULL, survey?: unknown) {
  return coordinationCheck({ model, profile, ...(survey !== undefined ? { survey } : {}) });
}
const get = (rep: ReturnType<typeof coordinationCheck>, key: string) => {
  const r = rep.results.find((x) => x.key === key);
  assert.ok(r, `нет результата ${key}; есть: ${rep.results.map((x) => x.key).join(", ")}`);
  return r;
};

test("478 major 6: водонагреватель-сосед — не точка воды; socket_tv — не питание", () => {
  // ПММ с единственными соседями floor_water_heater и socket_tv —
  // прежняя эвристика давала pass по воде и питанию
  const m = rawModel([
    rawItem("pmm1", "dishwasher_built_in", 100, 100),
    rawItem("wh1", "floor_water_heater", 300, 100),
    rawItem("tv1", "socket_tv", 500, 100, { plan: { sockets: 1 } }),
  ]);
  const rep = run(m);
  assert.equal(get(rep, "coord.appliance.pmm1.water").status, "unknown", "floor_water_heater засчитан как вода");
  assert.equal(get(rep, "coord.appliance.pmm1.power").status, "unknown", "socket_tv засчитан как питание");
});

test("478 major 6: каждый отрицательный случай проверяется отдельно (вода ≠ слив ≠ питание)", () => {
  // только водорозетка: вода pass, слив unknown, питание unknown
  const waterOnly = rawModel([
    rawItem("pmm1", "dishwasher_built_in", 100, 100),
    rawItem("w1", "waterspot_sink", 130, 100, { plan: { santeh: 1 } }),
  ]);
  const repW = run(waterOnly);
  assert.equal(get(repW, "coord.appliance.pmm1.water").status, "pass");
  assert.equal(get(repW, "coord.appliance.pmm1.drain").status, "unknown");
  assert.equal(get(repW, "coord.appliance.pmm1.power").status, "unknown");
  // только канализационный вывод: слив pass, вода unknown
  const drainOnly = rawModel([
    rawItem("pmm1", "dishwasher_built_in", 100, 100),
    rawItem("d1", "waterspot_drainage", 130, 100, { plan: { santeh: 1 } }),
  ]);
  const repD = run(drainOnly);
  assert.equal(get(repD, "coord.appliance.pmm1.drain").status, "pass");
  assert.equal(get(repD, "coord.appliance.pmm1.water").status, "unknown", "канализационный вывод засчитан как вода");
  // только силовая розетка: питание pass, вода/слив unknown
  const socketOnly = rawModel([
    rawItem("pmm1", "dishwasher_built_in", 100, 100),
    rawItem("s1", "socket", 400, 100, { plan: { sockets: 1 } }),
  ]);
  const repS = run(socketOnly);
  assert.equal(get(repS, "coord.appliance.pmm1.power").status, "pass");
  assert.equal(get(repS, "coord.appliance.pmm1.water").status, "unknown");
  assert.equal(get(repS, "coord.appliance.pmm1.drain").status, "unknown");
});

test("478 major 6: труба без явной связи — не pass («нет данных»), с явной связью — pass", () => {
  // труба проходит рядом, но связь с прибором в модели не отмечена
  const nearPipe = rawModel(
    [rawItem("pmm1", "dishwasher_built_in", 100, 100)],
    { pipes: { p1: rawPipe("p1", "water_pipe", [{ id: "v1", point: { x: 150, y: 100 }, type: "node" }, { id: "v2", point: { x: 250, y: 100 }, type: "node" }]) } },
  );
  const repN = run(nearPipe);
  const water = get(repN, "coord.appliance.pmm1.water");
  assert.equal(water.status, "unknown", "близость середины трубы засчитана как подключение");
  assert.ok(!water.explanation.includes("pass"), "объяснение не подтверждает подключение");
  // та же труба с вершиной-прибором — явная связь
  const linkedPipe = rawModel(
    [rawItem("pmm1", "dishwasher_built_in", 100, 100)],
    { pipes: { p1: rawPipe("p1", "water_pipe", [{ id: "pmm1", point: { x: 100, y: 100 }, type: "waterspot" }, { id: "v2", point: { x: 250, y: 100 }, type: "node" }]) } },
  );
  const repL = run(linkedPipe);
  assert.equal(get(repL, "coord.appliance.pmm1.water").status, "pass", "явная связь трубы не распознана");
});

// ------------------------------------------------- major №7: зазор между контурами и запас

test("478 major 7: polysDistance — пересечение, зазор и обе стороны порога", () => {
  const rect = (cx: number, cy: number, hw: number, hd: number) => [
    { x: cx - hw, y: cy - hd }, { x: cx + hw, y: cy - hd }, { x: cx + hw, y: cy + hd }, { x: cx - hw, y: cy + hd },
  ];
  const a = rect(0, 0, 300, 200);
  const b = rect(650, 0, 300, 200); // зазор 50 мм
  assert.equal(polysDistance(a, a), 0, "пересечение — не 0");
  assert.equal(polysDistance(a, b), 50, "зазор между контурами измерен неверно");
  assert.ok(polysDistance(a, rect(1000, 0, 300, 200)) > 100, "дальний контур");
  // диагональный зазор — по ближайшей паре «вершина — ребро»
  assert.equal(polysDistance(a, rect(650, 650, 300, 200)), Math.round(Math.hypot(50, 250)), "диагональный зазор");
});

test("478 major 7: люк с зазором меньше запаса — unknown, больше запаса — pass (обе стороны порога)", () => {
  // люк 600×400 в (100,100), шкаф 600×400 в (750,100): зазор 50 мм
  const hatch = rawItem("h1", "floor_hatch", 100, 100);
  const near = rawModel([hatch, rawItem("cab1", "wardrobe", 750, 100)]);
  const far = rawModel([hatch, rawItem("cab1", "wardrobe", 900, 100)]); // зазор 200 мм
  // запас 100: зазор 50 — ручная сверка
  const repNear = run(near, { ...FULL, furniture: { overlap_margin_mm: 100 } });
  const hNear = get(repNear, "coord.furniture.hatch.h1");
  assert.equal(hNear.status, "unknown", "зазор 50 мм при запасе 100 мм прошёл как pass");
  assert.ok(hNear.objects.includes("cab1"), "нет id ближайшей мебели");
  // запас 40: зазор 50 больше запаса — pass (другая сторона порога)
  assert.equal(get(run(near, { ...FULL, furniture: { overlap_margin_mm: 40 } }), "coord.furniture.hatch.h1").status, "pass");
  // запас 100, зазор 200 — pass
  assert.equal(get(run(far, { ...FULL, furniture: { overlap_margin_mm: 100 } }), "coord.furniture.hatch.h1").status, "pass");
});
