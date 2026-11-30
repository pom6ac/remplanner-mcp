// Этап 471: исправление находок ревью 469 (1 blocker + 10 major) — офлайн-тесты.
// №1 blocker: белый список вывода пробы (синтетический HTML с контрольным
// секретом, оба канала). №2: парсер перечня — контейнер/синтаксис/частичность.
// №4: подтверждённый пустой вариант / несовпадение пары / недостаток данных.
// №5–№7: сравнение — кабели, специализированные трубы, газ, повороты, демонтаж,
// уникальность в обе стороны. №8–№11: координация — нормализация, назначение
// точек, сводные статусы, соседства проёмов.
import "./helpers/tmp-home.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { parsePlanListing, compareCompactModels } from "../../src/variants.ts";
import { summarizePlannerHtml, formatPlannerHtmlSummary } from "../../scripts/probes/471-readonly-check.ts";
import { ServerContext } from "../../src/server/context.ts";
import { projectTools } from "../../src/server/tools-projects.ts";
import { variantTools } from "../../src/server/tools-variants.ts";
import { coordinationCheck, type CoordinationProfile } from "../../src/audit/coordination.ts";
import { toModel } from "../../src/model/canonical.ts";
import { compactModel, type CompactModel, type CompactItem, type CompactWall } from "../../src/model/compact.ts";
import { parseModelImport } from "../../src/model/import-schema.ts";
import type { LoadedModel } from "../../src/api.ts";
import type { Model } from "../../src/model/types.ts";

const ROOT = join(import.meta.dirname, "..", "..");

// ---------------------------------------------------------------- №1 blocker

// Синтетическая страница с КОНТРОЛЬНЫМ секретом (как data-authkey у body).
const SECRET = "cafe1111dead2222beef3333cafe4444";
const SECRET_PAGE = `<!doctype html><html><body data-plan_id="111111" data-authkey="${SECRET}">
<div id="planner_subobjects"><div class="planner_floors">
<a class="planner_subobjects_listing_item active" data-floor_id="222222" data-plan_id="111111" href="#">Планировка 1</a>
</div></div></body></html>`;

test("471 №1: белый список пробы — секрет не попадает в агрегаты (файл/stdout — одни строки)", () => {
  const summary = summarizePlannerHtml(SECRET_PAGE);
  const lines = formatPlannerHtmlSummary(summary);
  const json = JSON.stringify(summary);
  assert.ok(!json.includes(SECRET), "секрет в агрегатах");
  for (const line of lines) assert.ok(!line.includes(SECRET), "секрет в строках вывода");
  // агрегаты считаются корректно
  assert.equal(summary.container_found, true);
  assert.equal(summary.listing_complete, true);
  assert.equal(summary.listing_items, 1);
  assert.equal(summary.body_has_plan_id, true);
  assert.equal(summary.active_items, 1);
});

test("471 №1: проба 471 не печатает сырые теги/фрагменты, а только белый список", () => {
  const src471 = readFileSync(join(ROOT, "scripts/probes/471-readonly-check.ts"), "utf8");
  assert.ok(!/outerHTML/.test(src471), "проба печатает outerHTML");
  assert.ok(!/planner\/new body:/.test(src471), "проба печатает тело ответа");
  assert.ok(src471.includes("formatPlannerHtmlSummary"), "проба не использует белый список");
  // разведочные пробы 468, печатавшие ответ сайта (477 blocker №1), удалены из репо
  for (const gone of ["468-variants-scout.ts", "468-variants-planner-html.ts", "468-html-summary.ts"]) {
    assert.ok(!existsSync(join(ROOT, "scripts/probes", gone)), `разведочная проба ${gone} осталась в репо`);
  }
});

// ---------------------------------------------------------------- №2 парсер

test("471 №2: атрибуты в одинарных кавычках разбираются", () => {
  const html = `<div id="planner_subobjects"><a class='planner_subobjects_listing_item' data-floor_id='222222' data-plan_id='1001799' href='#'>Сценарий B</a></div>`;
  const l = parsePlanListing(html);
  assert.equal(l.complete, true);
  assert.deepEqual(l.plans.map((p) => [p.plan_id, p.floor_id, p.name]), [["1001799", "222222", "Сценарий B"]]);
});

test("471 №2: совпадение класса вне контейнера не считается элементом списка", () => {
  const html = `<div><a class="planner_subobjects_listing_item" data-plan_id="999">чужой</a></div>` +
    `<div id="planner_subobjects"><a class="planner_subobjects_listing_item" data-floor_id="1" data-plan_id="2">Настоящий</a></div>`;
  const l = parsePlanListing(html);
  assert.equal(l.plans.length, 1);
  assert.equal(l.plans[0]!.plan_id, "2");
  assert.equal(l.partial, true); // найдены совпадения вне контейнера — перечень неполный
  assert.equal(l.complete, false);
});

test("471 №2: без контейнера — complete:false, найденное вне — partial (не pass)", () => {
  const onlyOutside = parsePlanListing(`<a class="planner_subobjects_listing_item" data-plan_id="7">x</a>`);
  assert.equal(onlyOutside.complete, false);
  assert.equal(onlyOutside.partial, true);
  assert.equal(onlyOutside.plans.length, 0);
  const none = parsePlanListing("<html><body>просто страница</body></html>");
  assert.equal(none.complete, false);
  assert.equal(none.partial, false);
});

// ---------------------------------------------------------------- №3 project_open

function fixtureModel(): Model {
  const env = JSON.parse(readFileSync(join(ROOT, "tests/fixtures/anon-rect-4000x3000.json"), "utf8")) as { model: Model };
  return structuredClone(env.model);
}

/** Фикстура с положительными id запрошенной пары (505 №5): тело модели
 * подтверждает привязку только id той же пары; у фикстуры id 0 — обезличен. */
function withPair(m: Model | Record<string, unknown>, oid: string, pid: string): Record<string, unknown> {
  return { ...m, id: oid, plan_id: pid } as unknown as Record<string, unknown>;
}

const LISTING_OK = `<div id="planner_subobjects"><a class="planner_subobjects_listing_item" data-floor_id="1" data-plan_id="1" href="#">Основная</a><a class="planner_subobjects_listing_item" data-plan_id="42" href="#">Вариант</a></div>`;

function ctxFor(opts: { listing?: string; model?: Record<string, unknown>; planEcho?: string; byPlan?: Record<string, Partial<LoadedModel>> } = {}): ServerContext {
  let plannerGets = 0;
  // 504: привязка идёт через ctx.loadPlanModel (инъекция loadModel верхнего
  // уровня), открытие — через deps.loadModel; подмена одна и та же
  const loadModel = async (_s: unknown, _oid: unknown, pid: string): Promise<LoadedModel> => {
    const o = opts.byPlan?.[pid];
    return {
      object_id: o?.object_id ?? "123",
      plan_id: o?.plan_id ?? opts.planEcho ?? pid,
      save_id: o?.save_id ?? "5",
      units: "cm",
      data_empty: o?.data_empty ?? false,
      model: o?.model ?? withPair(opts.model ?? fixtureModel(), "123", pid),
    };
  };
  return new ServerContext({
    plannerPage: async () => {
      plannerGets++;
      return opts.listing ?? LISTING_OK;
    },
    loadModel: loadModel as never,
    deps: { loadModel },
  });
}

const text = (r: { content: Array<{ type: string; text?: string }> }): string => r.content[0]?.text ?? "";

test("471 №3: отказ по привязке — ДО переключения: модель, dirty и история прежнего проекта сохранены", async () => {
  // 504: источник привязки — ответ API модели; чужой plan (echo другой пары)
  // отклоняется ДО ctx.open — рабочая копия прежнего проекта не трогается
  const ctx = ctxFor({ byPlan: { "999": { plan_id: "42" } } });
  const open = projectTools(ctx)["project_open"]!;
  const first = JSON.parse(text(await open.handler({ object_id: "123" }))) as { project: { planId: string } };
  assert.equal(first.project.planId, "1");
  const ws = ctx.workspace();
  const modelBefore = JSON.stringify(ws.model);
  const historyBefore = ws.historyInfo();
  ws.project!.dirty = true; // несохранённые правки
  const res = await open.handler({ object_id: "123", plan_id: "999" });
  const payload = JSON.parse(text(res)) as { code?: string; details?: { reason?: string } };
  assert.equal(payload.code, "NOT_FOUND");
  assert.equal(payload.details?.reason, "plan_pair_mismatch");
  assert.equal(JSON.stringify(ws.model), modelBefore, "модель заменена");
  assert.equal(ws.project!.planId, "1");
  assert.equal(ws.project!.dirty, true, "dirty сброшен");
  assert.deepEqual(ws.historyInfo(), historyBefore, "история сброшена");
});

test("471 №3: явный plan_id=1 тоже проверяется (пустой ответ при save_id>0 — подпись 468-1)", async () => {
  // сайт МОЛЧА отдаёт пустую модель на несуществующий plan_id (проба 468-1)
  const ctx = ctxFor({ byPlan: { "1": { data_empty: true, model: {}, save_id: "5" } } });
  const open = projectTools(ctx)["project_open"]!;
  const res = await open.handler({ object_id: "123", plan_id: "1" });
  const payload = JSON.parse(text(res)) as { code?: string; details?: { reason?: string } };
  assert.equal(payload.code, "NOT_FOUND");
  assert.equal(payload.details?.reason, "empty_unconfirmed");
});

test("471 №3 + 505 №4: перечень страницы не используется; сбой чтения модели — отказ открытия (без второго GET)", async () => {
  let plannerGets = 0;
  let modelGets = 0;
  const loadModel = async (_s: unknown, _oid: unknown, pid: string): Promise<LoadedModel> => {
    modelGets++;
    // единственный GET модели падает — открытие отменяется целиком (505 №4:
    // второго GET нет, «продолжение открытия» с другим снимком исключено)
    if (modelGets === 1) throw new Error("сеть недоступна");
    return { object_id: "123", plan_id: pid, save_id: "5", units: "cm", data_empty: false, model: withPair(fixtureModel(), "123", pid) };
  };
  const ctx = new ServerContext({
    plannerPage: async () => {
      plannerGets++;
      return `<a class="planner_subobjects_listing_item" data-plan_id="1">Основная</a>`;
    },
    loadModel: loadModel as never,
    deps: { loadModel },
  });
  const open = projectTools(ctx)["project_open"]!;
  const res = JSON.parse(text(await open.handler({ object_id: "123", plan_id: "42" }))) as { code?: string };
  assert.equal(plannerGets, 0, "перечень страницы /planner/ не используется как источник привязки (504)");
  assert.equal(modelGets, 1, "второго GET нет — открытие не «продолжается» с другим снимком (505 №4)");
  assert.equal(res.code, "INTERNAL", "сбой чтения модели — отказ открытия (fail-closed)");
  assert.equal(ctx.workspaceOrNull, null, "рабочее пространство не создано на непроверенном снимке");
});

test("471 №3: умолчание «1» тоже проходит проверку привязки по ответу API модели", async () => {
  // cookie другого объекта: план «1» — echo «1», модель без положительных id — открывается
  const ctx = ctxFor();
  const open = projectTools(ctx)["project_open"]!;
  const res = JSON.parse(text(await open.handler({ object_id: "123" }))) as { project: { planId: string } };
  assert.equal(res.project.planId, "1");
});

// ---------------------------------------------------------------- №4 пустой вариант / пара id

function variantCtx(opts: { listing: string; byPlan: Record<string, { data_empty: boolean; model: Record<string, unknown>; plan_id: string }> }): ServerContext {
  return new ServerContext({
    plannerPage: async () => opts.listing,
    loadModel: async (_s, _oid, pid) => {
      const rec = opts.byPlan[pid] ?? opts.byPlan["*"]!;
      return { object_id: "123", plan_id: rec.plan_id, save_id: "7", units: "cm", data_empty: rec.data_empty, model: rec.model };
    },
  });
}

test("471 №4: подтверждённый перечнем пустой вариант — валидная пустая модель, не NOT_FOUND", async () => {
  const listing = `<div id="planner_subobjects"><a class="planner_subobjects_listing_item" data-plan_id="1" href="#">A</a><a class="planner_subobjects_listing_item" data-plan_id="2" href="#">B</a></div>`;
  const ctx = variantCtx({
    listing,
    byPlan: {
      "1": { data_empty: false, model: withPair(fixtureModel(), "123", "1"), plan_id: "1" },
      "2": { data_empty: true, model: {}, plan_id: "2" },
    },
  });
  const tools = variantTools(ctx);
  const res = await tools["variant_compare"]!.handler({ plan_a: "1", plan_b: "2", object_id: "123", tolerance_mm: 100 });
  const payload = JSON.parse(text(res)) as { code?: string; summary?: unknown };
  assert.equal(payload.code, undefined, "подтверждённый пустой вариант отклоняется");
  assert.ok(payload.summary, "нет отчёта сравнения");
});

test("471 №4: пустой ответ БЕЗ подтверждения перечня — недостаток данных (NOT_FOUND)", async () => {
  const ctx = variantCtx({
    listing: "<html><body>без перечня</body></html>",
    byPlan: { "*": { data_empty: true, model: {}, plan_id: "2" } },
  });
  const tools = variantTools(ctx);
  const res = await tools["variant_compare"]!.handler({ plan_a: "1", plan_b: "2", object_id: "123", tolerance_mm: 100 });
  assert.equal(JSON.parse(text(res)).code, "NOT_FOUND");
});

test("471 №4: сервер вернул другую пару id — NOT_FOUND, а не сравнение чужой модели", async () => {
  const listing = `<div id="planner_subobjects"><a class="planner_subobjects_listing_item" data-plan_id="1" href="#">A</a><a class="planner_subobjects_listing_item" data-plan_id="2" href="#">B</a></div>`;
  const ctx = variantCtx({
    listing,
    byPlan: { "*": { data_empty: false, model: withPair(fixtureModel(), "123", "999"), plan_id: "999" } },
  });
  const tools = variantTools(ctx);
  const res = await tools["variant_compare"]!.handler({ plan_a: "1", plan_b: "2", object_id: "123", tolerance_mm: 100 });
  const payload = JSON.parse(text(res)) as { code?: string };
  assert.equal(payload.code, "NOT_FOUND");
});

// ---------------------------------------------------------------- сравнение (№5–№7)

const item = (site_id: string, name: string, x: number, y: number, extra: Partial<CompactItem> = {}): CompactItem => ({
  id: site_id, site_id, name, x_mm: x, y_mm: y, angle_deg: 0, width_mm: 600, depth_mm: 400, height_mm: 0, ...extra,
});
const wall = (site_id: string, from: [number, number], to: [number, number], material = "a_block", extra: Partial<CompactWall> = {}): CompactWall => ({
  id: site_id, site_id, from, to, len_mm: Math.hypot(to[0]! - from[0]!, to[1]! - from[1]!), len_inner_mm: 0,
  thickness_mm: 200, plan: "a", material, openings: [], ...extra,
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

test("471 №7: два стула A против одного B в допуске — неоднозначно в обе стороны, порядок не решает", () => {
  const mkA = (): CompactModel => {
    const m = empty();
    m.items = [item("a1", "chair", 1000 - 50, 1000), item("a2", "chair", 1000 + 50, 1000)];
    return m;
  };
  const mkB = (): CompactModel => {
    const m = empty();
    m.items = [item("b1", "chair", 1000, 1000)];
    return m;
  };
  const ab = compareCompactModels(mkA(), mkB(), { tolerance_mm: 100 });
  const ba = compareCompactModels(mkB(), mkA(), { tolerance_mm: 100 });
  for (const [rep, side] of [[ab, "A→B"], [ba, "B→A"]] as const) {
    const f = cat(rep, "furniture");
    assert.equal(f.unchanged, 0, `${side}: есть определённый pass`);
    assert.equal(f.moved.length, 0, `${side}: определённый перенос`);
    assert.equal(f.ambiguous.length, 3, `${side}: не вся тройка в «нет данных»`);
    assert.ok(rep.summary.has_ambiguous, `${side}: has_ambiguous`);
    assert.equal(f.added.length + f.removed.length, 0, `${side}: ложное добавление/удаление`);
  }
});

test("471 №6: поворот стены вокруг центра — изменение, не «без изменений»", () => {
  const a = empty();
  a.walls = [wall("w1", [0, 0], [1000, 0])];
  const b = empty();
  b.walls = [wall("w1", [500, -500], [500, 500])];
  const rep = compareCompactModels(a, b, { tolerance_mm: 100 });
  const w = cat(rep, "walls");
  assert.equal(w.unchanged, 0);
  assert.ok(w.moved.length + w.added.length + w.removed.length + w.ambiguous.length > 0, "поворот не виден");
  // обратное направление оси — та же стена
  const c = empty();
  c.walls = [wall("w1", [1000, 0], [0, 0])];
  const repRev = compareCompactModels(a, c, { tolerance_mm: 100 });
  assert.equal(cat(repRev, "walls").unchanged, 1, "обратное направление оси считается изменением");
});

test("471 №6: демонтаж стены и поворот предмета — изменения по сигнатуре", () => {
  const a = empty();
  a.walls = [wall("w1", [0, 0], [1000, 0])];
  a.items = [item("i1", "sofa", 0, 0)];
  const b = empty();
  b.walls = [wall("w1", [0, 0], [1000, 0], "a_block", { demount: true })];
  b.items = [item("i1", "sofa", 0, 0, { angle_deg: 90 })];
  const rep = compareCompactModels(a, b, { tolerance_mm: 100 });
  assert.equal(cat(rep, "walls").unchanged, 0);
  assert.equal(cat(rep, "furniture").unchanged, 0);
  assert.ok(rep.summary.total_diffs > 0);
});

test("471 №6: газ — не вода; специализированные трубы климата сравниваются", () => {
  const a = empty();
  a.gas_lines = [{ id: "G1", site_id: "g1", from: [0, 0], to: [1000, 0], vertexes: 2, length_m: 1 }];
  a.pipes = [];
  a.pipes_heat = [{ id: "PH1", site_id: "ph1", type: "heat_pipe_hot", from: [0, 0], to: [500, 0], vertexes: 2, length_mm: 500, connected: [] }];
  const b = empty();
  const rep = compareCompactModels(a, b, { tolerance_mm: 100 });
  assert.equal(cat(rep, "other").removed.length, 1, "газ не в «воде»");
  assert.equal(cat(rep, "water").removed.length, 0);
  assert.equal(cat(rep, "heating").removed.length, 1, "труба отопления не видна");
});

test("471 №6/№5: кабели из эталонов редактора сравниваются без TypeError; перенос виден", () => {
  const cableFixture = JSON.parse(readFileSync(join(ROOT, "tests/fixtures/ui-ref-elec-cable.json"), "utf8")) as {
    model_cable: Record<string, unknown>; switch_item: Record<string, unknown>; lamp_item?: Record<string, unknown>;
  };
  const elec2 = JSON.parse(readFileSync(join(ROOT, "tests/fixtures/ui-ref-elec2-cable-socket.json"), "utf8")) as {
    model_object: Record<string, unknown>;
  };
  const build = (): Model => {
    const sw = cableFixture.switch_item as Record<string, unknown>;
    const lamp = (cableFixture.lamp_item ?? {}) as Record<string, unknown>;
    const raw: Record<string, unknown> = {
      v: 3, id: "0", plan_id: "0", total_height: 270, final: true,
      walls: {},
      items: Object.fromEntries([sw, lamp].filter((x) => x && x["id"]).map((x) => [x["id"] as string, x])),
      cables: { id1: cableFixture.model_cable },
      cables_socket: { id2: elec2.model_object },
      rooms2: {},
    };
    return toModel(raw);
  };
  const a = compactModel(build());
  assert.equal(a.cables.length, 1);
  assert.equal(a.cables_socket.length, 1);
  const rep = compareCompactModels(a, structuredClone(a), { tolerance_mm: 100 });
  assert.equal(rep.summary.total_diffs, 0, `идентичные модели с кабелями дали отличия: ${JSON.stringify(rep.summary)}`);
  // перенос вершины — изменение
  const b = build();
  const cable = (b.cables_socket as Record<string, Record<string, unknown>>)["id2"]!;
  const vertexes = cable["vertexes"] as Array<Record<string, unknown>>;
  vertexes[0]!["point"] = { x: 247.2 + 30, y: 347.8 + 30 };
  const repMoved = compareCompactModels(a, compactModel(b), { tolerance_mm: 100 });
  assert.ok(cat(repMoved, "electric").moved.length + cat(repMoved, "electric").ambiguous.length > 0, "перенос конца кабеля не виден");
});

test("471 №5: позиция кабеля не разрешилась — «нет данных», а не pass/удаление", () => {
  const a = empty();
  a.cables = [{ id: "CB1", site_id: "c1", switch_item_id: "sw", switch_sub_id: "s1", lamp_item_id: "lp", vertexes: 2, length_mm: 500 }];
  const b = empty();
  b.cables = [{ id: "CB1", site_id: "c1", switch_item_id: "sw", switch_sub_id: "s1", lamp_item_id: "lp", vertexes: 2, length_mm: 500 }];
  const rep = compareCompactModels(a, b, { tolerance_mm: 100 });
  assert.equal(rep.summary.total_diffs > 0, true, "неразрешённая позиция должна давать «нет данных»");
  assert.ok(rep.summary.has_ambiguous);
});

test("471 №6: позиция тёплого пола — из исходной модели, перенос виден", () => {
  const rawA: Record<string, unknown> = {
    v: 3, id: "0", plan_id: "0", total_height: 270, final: true, walls: {}, items: {}, rooms2: {},
    warm_floors: { wf1: { id: "wf1", type: "warm_floor", area: 5, length: 20, id_room: null, polygon: [{ x: 100, y: 100 }, { x: 200, y: 200 }] } },
  };
  const rawB: Record<string, unknown> = JSON.parse(JSON.stringify(rawA));
  (rawB["warm_floors"] as Record<string, Record<string, unknown>>)["wf1"]!["polygon"] = [{ x: 300, y: 100 }, { x: 400, y: 200 }];
  const a = compactModel(toModel(rawA));
  const b = compactModel(toModel(rawB));
  const rep = compareCompactModels(a, b, { tolerance_mm: 100, raw_a: rawA, raw_b: rawB });
  const h = cat(rep, "heating");
  assert.equal(h.unchanged, 0, "перенос контура не виден");
  assert.equal(h.removed.length + h.added.length + h.moved.length, 2, "перенос контура не виден");
  assert.equal(cat(rep, "heating").unchanged, 0);
});

// ---------------------------------------------------------------- координация (№8–№11)

type RawItem = Record<string, unknown>;
function rawWall(id: string, p1: [number, number], p2: [number, number], holes: RawItem = {}, depth = 20): RawItem {
  return { id, plan: "a", role: "wall", child: 0, archive: 0, demount: 0, depth, height: 270, p1: { x: p1[0], y: p1[1] }, p2: { x: p2[0], y: p2[1] }, material: "a_block", holes };
}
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

test("471 №8: минимальная модель без опущенных коллекций не падает (конверт и сама модель)", () => {
  const minimal = { v: 3, id: "0", plan_id: "0", total_height: 270, final: true, items: {} };
  const r1 = run(minimal, { id: "x" });
  assert.ok(r1.results.length > 0);
  const r2 = run({ model: minimal }, { id: "x" });
  assert.ok(r2.results.length > 0);
  // пустая модель вовсе без collections
  const r3 = run({ v: 3, id: "0", plan_id: "0", total_height: 270 }, { id: "x" });
  assert.ok(r3.results.length > 0);
});

test("471 №9: выключатель и основание группы — не питание; розетка — питание с измеренным расстоянием", () => {
  // группа socket_group с единственным light_switch — НЕ силовая розетка
  const switchGroup = rawModel([
    rawItem("pmm1", "dishwasher_built_in", 100, 100),
    rawItem("grp1", "socket_group", 150, 100, {
      plan: { light_connections: 29 },
      socket_group: [{ name: "light_switch", id: "ls1", center: { x: 150, y: 100 } }],
    }),
  ]);
  const repSwitch = run(switchGroup);
  assert.equal(get(repSwitch, "coord.appliance.pmm1.power").status, "unknown", "выключатель засчитан как питание");
  // силовая розетка: pass, fact — измеренное расстояние, objects — подтверждающий id
  const withSocket = rawModel([
    rawItem("pmm1", "dishwasher_built_in", 100, 100),
    rawItem("s1", "socket", 160, 100, { plan: { sockets: 1 } }),
  ]);
  const repSocket = run(withSocket);
  const power = get(repSocket, "coord.appliance.pmm1.power");
  assert.equal(power.status, "pass");
  assert.equal(power.fact?.value, 600, "fact не измеренное расстояние");
  assert.ok(power.objects.includes("s1"), "нет id подтверждающей розетки");
  // водорозетка — не питание, но вода
  const withWater = rawModel([
    rawItem("pmm1", "dishwasher_built_in", 100, 100),
    rawItem("w1", "waterspot_sink", 130, 100, { plan: { santeh: 1 } }),
  ]);
  const repWater = run(withWater);
  assert.equal(get(repWater, "coord.appliance.pmm1.power").status, "unknown", "водорозетка засчитана как питание");
  assert.equal(get(repWater, "coord.appliance.pmm1.water").status, "pass");
  // демонтированная розетка не даёт pass
  const demounted = rawModel([
    rawItem("pmm1", "dishwasher_built_in", 100, 100),
    rawItem("s1", "socket", 110, 100, { plan: { sockets: 1 }, demount: 1 }),
  ]);
  assert.notEqual(get(run(demounted), "coord.appliance.pmm1.power").status, "pass");
});

test("471 №10: люк сам себя не перекрывает; сводные статусы учитывают пересечения", () => {
  const hatch = rawModel([rawItem("h1", "floor_hatch", 100, 100, { width: 30, height: 30 })]);
  const rep = run(hatch);
  const hatchResult = get(rep, "coord.furniture.hatch.h1");
  assert.equal(hatchResult.status, "pass");
  assert.equal(hatchResult.objects.length, 1, "дважды собственный id в objects");
  // все розетки перекрыты — сводная unknown, не pass
  const covered = rawModel([
    rawItem("sofa1", "sofa", 200, 150, { width: 200, height: 90 }),
    rawItem("s1", "socket", 210, 150, { plan: { sockets: 1 } }),
    rawItem("s2", "socket", 220, 160, { plan: { sockets: 1 } }),
  ]);
  assert.equal(get(run(covered), "coord.furniture.sockets_clear").status, "unknown");
  // свободная розетка — pass
  const clear = rawModel([
    rawItem("sofa1", "sofa", 200, 150, { width: 200, height: 90 }),
    rawItem("s1", "socket", 450, 150, { plan: { sockets: 1 } }),
  ]);
  assert.equal(get(run(clear), "coord.furniture.sockets_clear").status, "pass");
});

test("471 №10: пересечение линии света с закладной у конца отрезка видно (не только середина)", () => {
  const model = rawModel(
    [],
    [],
    {
      total_height: 270,
      rooms2: {
        kit: {
          polygon: [{ x: 0, y: 0 }, { x: 600, y: 0 }, { x: 600, y: 300 }, { x: 0, y: 300 }], area: 11.25, zones: [{ name: "Кухня" }],
          rigels: { r1: { id: "r1", p1: { x: 150, y: 150 }, p2: { x: 250, y: 150 }, width: 10, ceiling_type: "gypsum", polygon: [] } },
        },
      },
      led_strips: {
        ls1: {
          id: "ls1", type: "led_strip", length: 4,
          vertexes: [
            { id: "n1", point: { x: 100, y: 150 }, type: "node" },
            { id: "n2", point: { x: 500, y: 150 }, type: "node" },
          ],
        },
      },
    },
  );
  const rep = run(model);
  const r = get(rep, "coord.light.rigel.ls1");
  assert.equal(r.status, "unknown", "пересечение у конца линии пропущено");
  assert.equal(get(rep, "coord.light.rigels_clear").status, "unknown", "сводный pass при пересечении");
});

test("471 №11: запас пересечения не задан — unknown с запросом, ноль не подставляется", () => {
  const m = rawModel([
    rawItem("sofa1", "sofa", 200, 150, { width: 200, height: 90 }),
    rawItem("s1", "socket", 210, 150, { plan: { sockets: 1 } }),
  ]);
  const rep = run(m, { id: "no-margin" });
  const summary = get(rep, "coord.furniture.sockets_clear");
  assert.equal(summary.status, "unknown");
  assert.ok(summary.needs.some((n) => n.includes("overlap_margin_mm")));
});

test("471 №11: соседи двери — геометрически, с толщиной стены и частичным ребром", () => {
  const door = { d1: { id: "d1", plan: "a", type: "single", group: "doors", pc: { x: 400, y: 150 }, width: 80, height: 200, depth: 4 } };
  // толстая стена (30 см): внутренние грани в 15 см от оси — прежний допуск 10 см терял пару
  const thick = rawModel([], [rawWall("w1", [400, 0], [400, 300], door, 30)], {
    rooms2: {
      kit: { polygon: [{ x: 0, y: 0 }, { x: 400, y: 0 }, { x: 400, y: 300 }, { x: 0, y: 300 }], area: 12, zones: [{ name: "Кухня" }] },
      bath: { polygon: [{ x: 400, y: 0 }, { x: 600, y: 0 }, { x: 600, y: 300 }, { x: 400, y: 300 }], area: 6, zones: [{ name: "Санузел" }] },
    },
  });
  const ff = (id: string, element: string, value_mm: number): unknown => ({ kind: "finish_floor_level", id, source: "п", date: "2026-11-01", element, value_mm, datum: "плита", state: "finish" });
  const survey = { id: "s", entries: [ff("ff1", "kit", 0), ff("ff2", "bath", 10)] };
  const rep = run(thick, FULL, survey);
  assert.equal(get(rep, "coord.floor_levels.bath|kit").status, "pass");
  // длинная стена, дверь между средним и нижним помещением: частичное совпадение рёбер
  const long = rawModel([], [rawWall("w2", [0, 0], [1000, 0], { d1: { ...door.d1, pc: { x: 500, y: 0 } } }, 20)], {
    rooms2: {
      left: { polygon: [{ x: 0, y: 0 }, { x: 400, y: 0 }, { x: 400, y: 300 }, { x: 0, y: 300 }], area: 12, zones: [{ name: "Слева" }] },
      mid: { polygon: [{ x: 400, y: 0 }, { x: 600, y: 0 }, { x: 600, y: 300 }, { x: 400, y: 300 }], area: 6, zones: [{ name: "Середина" }] },
      right: { polygon: [{ x: 600, y: 0 }, { x: 1000, y: 0 }, { x: 1000, y: 300 }, { x: 600, y: 300 }], area: 12, zones: [{ name: "Справа" }] },
      below: { polygon: [{ x: 0, y: -300 }, { x: 1000, y: -300 }, { x: 1000, y: 0 }, { x: 0, y: 0 }], area: 30, zones: [{ name: "Снизу" }] },
    },
  });
  const repLong = run(long, FULL, { id: "s", entries: [ff("f1", "mid", 0), ff("f2", "below", 5)] });
  assert.equal(get(repLong, "coord.floor_levels.below|mid").status, "pass", "частичное ребро длинной стены потеряно");
  // соседей не определить — unknown, а не пропуск
  const single = rawModel([], [rawWall("w3", [400, 0], [400, 300], door, 20)], {
    rooms2: { kit: { polygon: [{ x: 0, y: 0 }, { x: 400, y: 0 }, { x: 400, y: 300 }, { x: 0, y: 300 }], zones: [{ name: "Кухня" }] } },
  });
  const repSingle = run(single, FULL, { id: "s", entries: [ff("f1", "kit", 0)] });
  const doorRes = repSingle.results.find((r) => r.key.startsWith("coord.floor_levels.door."));
  assert.ok(doorRes, "нет записи о неопределённом проёме");
  assert.equal(doorRes!.status, "unknown");
});
