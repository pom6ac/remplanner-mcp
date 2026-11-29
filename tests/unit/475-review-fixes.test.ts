// Этап 475: исправление повторного ревью 473 (fix-2 feat/p1) — офлайн-тесты.
// №1 blocker: белый список проб для обоих получателей (секрет в ключе JSON,
// в plan_id, в outerHTML; валидация ID в parseLoadResponse; СТОП до второго GET).
// №2: парсер перечня — кавычки в атрибутах, точные токены класса, обрезанный
// контейнер. №4: подтверждение привязки по каждому id, различие причин отказа.
// №5: трассы по всем вершинам и длине. №6: высота предмета, концы закладной.
// №9: вода/слив без точек подключения — unknown, сосед-прибор не основание.
// №11: добавочный запас у стены не маскирует зазор. Доп. major 1–3.
import "./helpers/tmp-home.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { parsePlanListing, compareCompactModels } from "../../src/variants.ts";
import { summarizeCmRuler } from "../../scripts/probes/113-dims-offset.ts";
import { runPlannerHtmlProbe } from "../../scripts/probes/468-variants-planner-html.ts";
import { runReadonlyCheck } from "../../scripts/probes/471-readonly-check.ts";
import { ServerContext } from "../../src/server/context.ts";
import { variantTools } from "../../src/server/tools-variants.ts";
import { coordinationCheck, type CoordinationProfile } from "../../src/audit/coordination.ts";
import { parseLoadResponse } from "../../src/api.ts";
import { compactModel, type CompactModel, type CompactItem, type CompactWall } from "../../src/model/compact.ts";
import type { Model } from "../../src/model/types.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dirname, "..", "..");
const SECRET = "cafe1111dead2222beef3333cafe4444";

// ---------------------------------------------------------------- №1 blocker

test("475 №1: parseLoadResponse отклоняет нечисловой ID и не выводит значение", () => {
  const bad = (): unknown => parseLoadResponse({ object_id: "1", plan_id: `9${SECRET}` as unknown as string, save_id: "2", data: "{}" });
  assert.throws(bad, /plan_id/);
  try {
    bad();
  } catch (e) {
    assert.ok(!String(e).includes(SECRET), "значение нечислового ID попало в ошибку");
  }
  // пустые допустимы (data_empty), числовые нормализуются в строки
  const ok = parseLoadResponse({ object_id: 12 as unknown as string, plan_id: "", save_id: 3 as unknown as string, data: "" });
  assert.deepEqual([ok.object_id, ok.plan_id, ok.save_id, ok.data_empty], ["12", "", "3", true]);
});

test("475 №1: секрет в ключе JSON и в model.plan_id не идёт в stdout/файл (оба канала — одни строки)", async () => {
  const lines: string[] = [];
  const page =
    `<!doctype html><html><body data-plan_id="222" data-authkey="${SECRET}">` +
    `<div id="planner_subobjects"><a class="planner_subobjects_listing_item" data-plan_id="222">План</a></div></body></html>`;
  await runPlannerHtmlProbe({
    env: { devObject: "111", devPlan: "222" },
    getJson: async (path) => {
      if (path.includes("planner/new")) return { [`sess_${SECRET}`]: "v", junk: 1 };
      return {
        object_id: "1", plan_id: "222", save_id: "5",
        data: JSON.stringify({ plan_id: SECRET, walls: { w1: {} } }),
      };
    },
    getRaw: async () => ({ status: 200, text: async () => page }),
    log: (s) => lines.push(s),
    sleep: async () => {},
  });
  const out = lines.join("\n");
  assert.ok(!out.includes(SECRET), "секрет попал в вывод пробы 468");
  assert.ok(out.includes("top_level_fields=2"), "ключи JSON печатаются вместо счётчика");
  assert.ok(out.includes("model.plan_id=<не-числовой>"), "model.plan_id без маски");
  assert.ok(out.includes("planner html: status=200"), "агрегаты страницы не выведены");
  assert.ok(out.includes("unchanged=true"), "контроль save_id потерян");
});

test("475 №1: секрет в outerHTML узла не идёт в файл — агрегат из белого списка", () => {
  const bad = summarizeCmRuler({ found: true, tag: `div data-authkey="${SECRET}"`, attr_count: 5, has_offset: true });
  assert.equal(bad.tag, "<неимя-тега>");
  assert.ok(!JSON.stringify(bad).includes(SECRET), "секрет из outerHTML в агрегате");
  const ok = summarizeCmRuler({ found: true, tag: "DIV", attr_count: 3, has_offset: false });
  assert.deepEqual(ok, { found: true, tag: "div", attr_count: 3, has_offset: false });
});

// ---------------------------------------------------------------- №2 парсер

test("475 №2: кавычки в атрибутах не рвут тег (title=\"x > y\")", () => {
  const html = `<div id="planner_subobjects">` +
    `<a class="planner_subobjects_listing_item" data-plan_id="2" href="#">Два</a>` +
    `<a class="planner_subobjects_listing_item" title="x > y" data-plan_id="3" href="#">Три</a></div>`;
  const l = parsePlanListing(html);
  assert.equal(l.complete, true, "второй элемент потерян из-за > в атрибуте");
  assert.deepEqual(l.plans.map((p) => p.plan_id), ["2", "3"]);
  assert.equal(l.container_found, true);
});

test("475 №2: обрезанный контейнер — complete:false (частичный перечень)", () => {
  const html = `<div id="planner_subobjects"><a class="planner_subobjects_listing_item" data-plan_id="2">Два</a>`;
  const l = parsePlanListing(html);
  assert.equal(l.plans.length, 1);
  assert.equal(l.complete, false, "обрезанный контейнер не доказывает полноту");
  assert.equal(l.partial, true);
  assert.equal(l.container_found, true);
});

test("475 №2: класс и active — точные токены, подстрока в другом классе не элемент", () => {
  const html = `<div id="planner_subobjects">` +
    `<a class="planner_subobjects_listing_item_expanded" data-plan_id="5">Не элемент</a>` +
    `<a class="planner_subobjects_listing_item active" data-plan_id="6" title="planner_subobjects_listing_item">Элемент</a></div>`;
  const l = parsePlanListing(html);
  assert.equal(l.plans.length, 1, "подстрока класса принята за элемент");
  assert.equal(l.plans[0]!.plan_id, "6");
  assert.equal(l.plans[0]!.active, true);
});

// ---------------------------------------------------------------- №4 привязка по каждому id

function fixtureModel(): Model {
  const env = JSON.parse(readFileSync(join(ROOT, "tests/fixtures/anon-rect-4000x3000.json"), "utf8")) as { model: Model };
  return structuredClone(env.model);
}

const text = (r: { content: Array<{ type: string; text?: string }> }): string => r.content[0]?.text ?? "";

function variantCtx(opts: { listing: string; byPlan: Record<string, { data_empty: boolean; model: Record<string, unknown>; plan_id: string }> }): ServerContext {
  return new ServerContext({
    plannerPage: async () => opts.listing,
    loadModel: async (_s, _oid, pid) => {
      const rec = opts.byPlan[pid] ?? opts.byPlan["*"]!;
      return { object_id: "123", plan_id: rec.plan_id, save_id: "7", units: "cm", data_empty: rec.data_empty, model: rec.model };
    },
  });
}

test("475 №4: оба id найдены в контейнере, третий элемент снаружи — пустые модели валидны", async () => {
  // перечень частичный (элемент «3» вне контейнера), но оба сравниваемых id
  // подтверждены строками ВНУТРИ контейнера — пустые модели открываются
  const listing = `<div id="planner_subobjects"><a class="planner_subobjects_listing_item" data-plan_id="1">A</a><a class="planner_subobjects_listing_item" data-plan_id="2">B</a></div>` +
    `<div><a class="planner_subobjects_listing_item" data-plan_id="3">C</a></div>`;
  const ctx = variantCtx({
    listing,
    byPlan: {
      "1": { data_empty: true, model: {}, plan_id: "1" },
      "2": { data_empty: true, model: {}, plan_id: "2" },
    },
  });
  const res = await variantTools(ctx)["variant_compare"]!.handler({ plan_a: "1", plan_b: "2", object_id: "123", tolerance_mm: 100 });
  const payload = JSON.parse(text(res)) as { code?: string; summary?: unknown };
  assert.equal(payload.code, undefined, "частичный перечень при найденных строках ложно отклонил пустые варианты");
  assert.ok(payload.summary, "нет отчёта сравнения");
});

test("475 №4: непустая модель без echo plan_id и без подтверждения — NOT_FOUND no_echo_unconfirmed", async () => {
  const ctx = variantCtx({
    listing: "<html><body>без перечня</body></html>",
    byPlan: { "*": { data_empty: false, model: fixtureModel() as unknown as Record<string, unknown>, plan_id: "" } },
  });
  const res = await variantTools(ctx)["variant_compare"]!.handler({ plan_a: "1", plan_b: "2", object_id: "123", tolerance_mm: 100 });
  const payload = JSON.parse(text(res)) as { code?: string; details?: { reason?: string } };
  assert.equal(payload.code, "NOT_FOUND");
  assert.equal(payload.details?.reason, "no_echo_unconfirmed");
});

test("475 №4: пустой ответ без подтверждения — причина empty_unconfirmed (отличима от no_echo)", async () => {
  const ctx = variantCtx({
    listing: "<html><body>без перечня</body></html>",
    byPlan: { "*": { data_empty: true, model: {}, plan_id: "" } },
  });
  const res = await variantTools(ctx)["variant_compare"]!.handler({ plan_a: "1", plan_b: "2", object_id: "123", tolerance_mm: 100 });
  const payload = JSON.parse(text(res)) as { code?: string; details?: { reason?: string } };
  assert.equal(payload.code, "NOT_FOUND");
  assert.equal(payload.details?.reason, "empty_unconfirmed");
});

// ---------------------------------------------------------------- №5 трассы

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
const cat = (rep: ReturnType<typeof compareCompactModels>, c: string) => {
  const x = rep.categories.find((k) => k.category === c);
  assert.ok(x, `нет категории ${c}`);
  return x;
};
const elecCable = (site_id: string, points: Array<[number, number]>, length_mm: number) => ({
  id: site_id, site_id, type: "cable_socket", connected: [],
  vertex_list: points.map(([x, y], i) => ({ index: i, kind: "node" as const, x_mm: x, y_mm: y })),
  vertexes: points.length, length_mm,
});

test("475 №5: перенос внутренней вершины трассы виден при прежних концах", () => {
  const a = empty();
  a.cables_socket = [elecCable("e1", [[0, 0], [500, 0], [1000, 0]], 1000)] as never;
  const b = empty();
  b.cables_socket = [elecCable("e1", [[0, 0], [500, 500], [1000, 0]], 1000)] as never;
  const rep = compareCompactModels(a, b, { tolerance_mm: 10 });
  const e = cat(rep, "electric");
  assert.equal(e.unchanged, 0, "перенос средней вершины не виден");
  assert.ok(
    e.added.length + e.removed.length + e.moved.length + e.ambiguous.length > 0,
    "перенос средней вершины не виден",
  );
  // обратный порядок вершин — та же трасса
  const c = empty();
  c.cables_socket = [elecCable("e1", [[1000, 0], [500, 0], [0, 0]], 1000)] as never;
  const repRev = compareCompactModels(a, c, { tolerance_mm: 10 });
  assert.equal(cat(repRev, "electric").unchanged, 1, "обратный порядок вершин считается изменением");
});

test("475 №5: смена длины трассы при прежних концах — отличие", () => {
  const a = empty();
  a.cables_socket = [elecCable("e1", [[0, 0], [1000, 0]], 1000)] as never;
  const b = empty();
  b.cables_socket = [elecCable("e1", [[0, 0], [0, 1000]], 1500)] as never;
  const rep = compareCompactModels(a, b, { tolerance_mm: 10 });
  const e = cat(rep, "electric");
  assert.equal(e.unchanged, 0, "смена длины при прежних концах не видна");
  assert.ok(e.added.length + e.removed.length + e.moved.length + e.ambiguous.length > 0);
});

// ---------------------------------------------------------------- №6 высота и закладные

test("475 №6: смена высоты предмета — изменение сигнатуры", () => {
  const a = empty();
  a.items = [item("i1", "wardrobe", 0, 0, { height_mm: 2000 })];
  const b = empty();
  b.items = [item("i1", "wardrobe", 0, 0, { height_mm: 2400 })];
  const rep = compareCompactModels(a, b, { tolerance_mm: 10 });
  const f = cat(rep, "furniture");
  assert.equal(f.unchanged, 0, "смена высоты шкафа не видна");
  assert.ok(f.added.length + f.removed.length > 0, "смена высоты шкафа не видна");
});

test("475 №6: поворот потолочной закладной вокруг центра — сравнение по концам", () => {
  const a = empty();
  a.ceiling_rigels = [{ id: "r1", site_id: "r1", room_id: "r", from: [0, 0], to: [1000, 0], width_mm: 50, ceiling_type: "gypsum" }];
  const b = empty();
  b.ceiling_rigels = [{ id: "r1", site_id: "r1", room_id: "r", from: [500, -500], to: [500, 500], width_mm: 50, ceiling_type: "gypsum" }];
  const rep = compareCompactModels(a, b, { tolerance_mm: 10 });
  const o = cat(rep, "other");
  assert.equal(o.unchanged, 0, "поворот закладной вокруг центра не виден");
  assert.ok(o.added.length + o.removed.length + o.moved.length + o.ambiguous.length > 0, "поворот закладной не виден");
  // та же ось в обратном направлении — без изменений
  const c = empty();
  c.ceiling_rigels = [{ id: "r1", site_id: "r1", room_id: "r", from: [1000, 0], to: [0, 0], width_mm: 50, ceiling_type: "gypsum" }];
  const repRev = compareCompactModels(a, c, { tolerance_mm: 10 });
  assert.equal(cat(repRev, "other").unchanged, 1, "обратное направление оси считается изменением");
});

// ---------------------------------------------------------------- доп. major 1

test("475 доп. major 1: спорные переносы — «нет данных» в обоих направлениях сравнения", () => {
  const twoA = (): CompactModel => {
    const m = empty();
    m.items = [item("a1", "chair", 800, 1000), item("a2", "chair", 1200, 1000)];
    return m;
  };
  const oneB = (): CompactModel => {
    const m = empty();
    m.items = [item("b1", "chair", 1000, 1000)];
    return m;
  };
  for (const [x, y, side] of [[twoA(), oneB(), "A→B"], [oneB(), twoA(), "B→A"]] as const) {
    const rep = compareCompactModels(x, y, { tolerance_mm: 100 });
    const f = cat(rep, "furniture");
    assert.equal(f.added.length, 0, `${side}: ложное добавление`);
    assert.equal(f.removed.length, 0, `${side}: ложное удаление`);
    assert.equal(f.moved.length, 0, `${side}: ложный перенос`);
    assert.equal(f.ambiguous.length, 3, `${side}: не вся тройка в «нет данных»`);
  }
});

// ---------------------------------------------------------------- №9 вода/слив

type RawItem = Record<string, unknown>;
function rawItem(id: string, name: string, x: number, y: number, extra: RawItem = {}): RawItem {
  return { id, name, pc: { x, y }, angle: 0, width: 60, height: 40, self_height: 90, plan: { furniture: 1 }, ...extra };
}
function rawModel(items: RawItem[], walls: RawItem[] = [], extra: RawItem = {}): Record<string, unknown> {
  return {
    v: 3, id: "0", plan_id: "0",
    walls: Object.fromEntries(walls.map((w) => [w.id as string, w])),
    items: Object.fromEntries(items.map((i) => [i.id as string, i])),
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

test("475 №9: соседняя мойка — не основание для pass по воде и сливу (нет точек — unknown)", () => {
  const m = rawModel([
    rawItem("pmm1", "dishwasher_built_in", 100, 100),
    rawItem("sink1", "sink", 400, 100),
  ]);
  const rep = run(m);
  assert.equal(get(rep, "coord.appliance.pmm1.water").status, "unknown", "соседняя мойка засчитана как вода");
  assert.equal(get(rep, "coord.appliance.pmm1.drain").status, "unknown", "соседняя мойка засчитана как слив");
});

test("475 №9: водорозетка — вода (pass), но не слив (unknown)", () => {
  const m = rawModel([
    rawItem("pmm1", "dishwasher_built_in", 100, 100),
    rawItem("w1", "waterspot_sink", 130, 100, { plan: { santeh: 1 } }),
  ]);
  const rep = run(m);
  assert.equal(get(rep, "coord.appliance.pmm1.water").status, "pass");
  assert.equal(get(rep, "coord.appliance.pmm1.drain").status, "unknown", "водорозетка засчитана как слив");
});

// ---------------------------------------------------------------- №11 зазор у проёма

function rawWall(id: string, p1: [number, number], p2: [number, number], holes: RawItem = {}, depth = 20): RawItem {
  return { id, plan: "a", role: "wall", child: 0, archive: 0, demount: 0, depth, height: 270, p1: { x: p1[0], y: p1[1] }, p2: { x: p2[0], y: p2[1] }, material: "a_block", holes };
}
const DOOR = { d1: { id: "d1", plan: "a", type: "single", group: "doors", pc: { x: 400, y: 150 }, width: 80, height: 200, depth: 4 } };
const ff = (id: string, element: string, value_mm: number): unknown => ({ kind: "finish_floor_level", id, source: "п", date: "2026-11-01", element, value_mm, datum: "плита", state: "finish" });

test("475 №11: зазор 9 см между гранью стены и контуром комнаты — не pass, сосед неопределён", () => {
  // стена по x=400, толщина 30 (грани 385/415), вторая комната начинается на x=424
  const gap = rawModel([], [rawWall("w1", [400, 0], [400, 300], DOOR, 30)], {
    rooms2: {
      kit: { polygon: [{ x: 0, y: 0 }, { x: 400, y: 0 }, { x: 400, y: 300 }, { x: 0, y: 300 }], zones: [{ name: "Кухня" }] },
      hall: { polygon: [{ x: 424, y: 0 }, { x: 600, y: 0 }, { x: 600, y: 300 }, { x: 424, y: 300 }], zones: [{ name: "Коридор" }] },
    },
  });
  const rep = run(gap, FULL, { id: "s", entries: [ff("f1", "kit", 0), ff("f2", "hall", 0)] });
  const levels = rep.results.filter((r) => r.key.startsWith("coord.floor_levels."));
  assert.ok(!levels.some((r) => r.status === "pass"), "зазор 9 см замаскирован добавочным запасом");
  const doorRes = rep.results.find((r) => r.key.startsWith("coord.floor_levels.door."));
  assert.ok(doorRes, "нет записи о неопределённом проёме");
  assert.equal(doorRes!.status, "unknown");
});

test("475 №11: контуры на гранях и на оси толстой стены — пара находится (pass)", () => {
  // обе комнаты примыкают: рёбра на оси (x=400) — в полосе толщины
  const faces = rawModel([], [rawWall("w1", [400, 0], [400, 300], DOOR, 30)], {
    rooms2: {
      kit: { polygon: [{ x: 0, y: 0 }, { x: 400, y: 0 }, { x: 400, y: 300 }, { x: 0, y: 300 }], area: 12, zones: [{ name: "Кухня" }] },
      bath: { polygon: [{ x: 400, y: 0 }, { x: 600, y: 0 }, { x: 600, y: 300 }, { x: 400, y: 300 }], area: 6, zones: [{ name: "Санузел" }] },
    },
  });
  const rep = run(faces, FULL, { id: "s", entries: [ff("f1", "kit", 0), ff("f2", "bath", 10)] });
  assert.equal(get(rep, "coord.floor_levels.bath|kit").status, "pass", "пара через дверь потеряна");
});

// ---------------------------------------------------------------- доп. major 2

test("475 доп. major 2: частичное перекрытие люка — unknown (пересечение контуров), не pass", () => {
  // люк 60×40 в (100,100) и шкаф 60×40 в (145,100): общая полоса 15 см,
  // центр люка вне шкафа — прежняя проверка центра давала pass
  const m = rawModel([
    rawItem("h1", "floor_hatch", 100, 100),
    rawItem("cab1", "wardrobe", 145, 100),
  ]);
  const rep = run(m);
  const hatch = get(rep, "coord.furniture.hatch.h1");
  assert.equal(hatch.status, "unknown", "частичное перекрытие люка дало pass");
  assert.ok(hatch.objects.includes("cab1"), "нет id блокирующей мебели");
  // без пересечения — pass
  const clear = rawModel([rawItem("h1", "floor_hatch", 100, 100), rawItem("cab1", "wardrobe", 400, 100)]);
  assert.equal(get(run(clear), "coord.furniture.hatch.h1").status, "pass");
});

// ---------------------------------------------------------------- доп. major 3

test("475 доп. major 3: СТОП-расхождение — ровно один GET, страница не читается", async () => {
  const lines: string[] = [];
  let jsonGets = 0;
  let rawGets = 0;
  const out = await runReadonlyCheck({
    env: { objectId: "7886243", planId: "42", expectSaveId: "7" },
    getJson: async () => {
      jsonGets++;
      return { object_id: "7886243", plan_id: "43", save_id: "8", data: "{}" };
    },
    getRaw: async () => {
      rawGets++;
      return { status: 200, text: async () => "<html></html>" };
    },
    log: (s) => lines.push(s),
    sleep: async () => {},
  });
  assert.equal(out.code, 80);
  assert.equal(out.stop, true);
  assert.equal(jsonGets, 1, "после СТОП выполнен второй GET");
  assert.equal(rawGets, 0, "после СТОП запрошена страница /planner/");
  assert.ok(!lines.join("\n").includes("planner html"), "после СТОП печатаются агрегаты страницы");
});

test("475 доп. major 3: совпадение plan_id и save_id — два GET, код 0", async () => {
  const lines: string[] = [];
  let jsonGets = 0;
  let rawGets = 0;
  const page = `<html><body data-plan_id="42"><div id="planner_subobjects"><a class="planner_subobjects_listing_item" data-plan_id="42">План</a></div></body></html>`;
  const out = await runReadonlyCheck({
    env: { objectId: "7886243", planId: "42", expectSaveId: "7" },
    getJson: async () => {
      jsonGets++;
      return { object_id: "7886243", plan_id: "42", save_id: "7", data: "{}" };
    },
    getRaw: async () => {
      rawGets++;
      return { status: 200, text: async () => page };
    },
    log: (s) => lines.push(s),
    sleep: async () => {},
  });
  assert.equal(out.code, 0);
  assert.equal(jsonGets, 1, "лишний GET модели при совпадении");
  assert.equal(rawGets, 1);
  assert.ok(lines.join("\n").includes("OK probe 471 complete"));
});

test("475 доп. major 3: нечисловые id конфигурации — отказ до любого GET", async () => {
  let jsonGets = 0;
  const out = await runReadonlyCheck({
    env: { objectId: `78${SECRET}`, planId: "42" },
    getJson: async () => { jsonGets++; return {}; },
    getRaw: async () => ({ status: 200, text: async () => "" }),
    log: () => {},
    sleep: async () => {},
  });
  assert.equal(out.code, 1);
  assert.equal(jsonGets, 0, "GET при нечисловом id конфигурации");
});
