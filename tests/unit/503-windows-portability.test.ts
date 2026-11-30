// 503/504: тесты на новое поведение — resolvePlanId (явный plan_id, cookie
// object_plan_id при совпадении object_id, иначе «1»), проверка привязки
// object_id ↔ plan_id по ОТВЕТУ API модели (504: перечень страницы /planner/
// формируется из cookie сессии и доказательством не служит), и выбор слоя
// render_plan (pickRenderTargetInPage, мок DOM).
import "./helpers/tmp-home.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ServerContext } from "../../src/server/context.ts";
import { projectTools } from "../../src/server/tools-projects.ts";
import { pickRenderTargetInPage } from "../../src/editor/adapter.ts";
import { STATE_PATH } from "../../src/config.ts";
import { saveSession } from "../../src/session.ts";
import type { LoadedModel } from "../../src/api.ts";
import type { Model } from "../../src/model/types.ts";

const ROOT = join(import.meta.dirname, "..", "..");

function fixtureModel(): Model {
  const env = JSON.parse(readFileSync(join(ROOT, "tests/fixtures/anon-rect-4000x3000.json"), "utf8")) as { model: Model };
  return structuredClone(env.model);
}

/** Фикстура с положительными id запрошенной пары (505 №5): тело модели
 * подтверждает привязку только id той же пары; у фикстуры id 0 — обезличен. */
function withPair(m: Model | Record<string, unknown>, oid: string, pid: string): Record<string, unknown> {
  return { ...m, id: oid, plan_id: pid } as unknown as Record<string, unknown>;
}

function withCookies(cookies: Array<{ name: string; value: string }>): void {
  saveSession(STATE_PATH, {
    cookies: cookies.map((c) => ({ ...c, domain: "remplanner.ru", path: "/", expires: Math.floor(Date.now() / 1000) + 3600 })),
    account: true,
  });
}

const text = (r: { content: Array<{ type: string; text?: string }> }): string => r.content[0]?.text ?? "";

// -------------------------------------------------------------- resolvePlanId

test("503: resolvePlanId — явный plan_id уважается", () => {
  withCookies([{ name: "object_id", value: "123" }, { name: "object_plan_id", value: "42" }]);
  const ctx = new ServerContext();
  assert.equal(ctx.resolvePlanId("123", " 777 "), "777");
});

test("503: resolvePlanId — без явного plan_id берётся cookie при совпадении object_id", () => {
  withCookies([{ name: "object_id", value: "123" }, { name: "object_plan_id", value: "42" }]);
  const ctx = new ServerContext();
  assert.equal(ctx.resolvePlanId("123", ""), "42");
  assert.equal(ctx.resolvePlanId("123", undefined), "42");
});

test("505 №7: resolvePlanId — явный «1» НЕ подменяется cookie (отсутствие аргумента ≠ явная «1»)", () => {
  withCookies([{ name: "object_id", value: "123" }, { name: "object_plan_id", value: "42" }]);
  const ctx = new ServerContext();
  assert.equal(ctx.resolvePlanId("123", "1"), "1", "явный plan_id «1» — выбор пользователя, cookie не подменяет");
  assert.equal(ctx.resolvePlanId("123", " 1 "), "1", "пробелы не превращают «1» в «не передан»");
});

test("503: resolvePlanId — cookie другого объекта игнорируется", () => {
  withCookies([{ name: "object_id", value: "999" }, { name: "object_plan_id", value: "42" }]);
  const ctx = new ServerContext();
  assert.equal(ctx.resolvePlanId("123", ""), "1");
  assert.equal(ctx.resolvePlanId("123", "1"), "1");
});
test("503: resolvePlanId — нет cookie / пустой object_plan_id → «1»", () => {
  withCookies([{ name: "sid", value: "x" }]);
  const ctx = new ServerContext();
  assert.equal(ctx.resolvePlanId("123", ""), "1");
  withCookies([{ name: "object_id", value: "123" }]);
  const ctx2 = new ServerContext();
  assert.equal(ctx2.resolvePlanId("123", ""), "1");
});

// ------------------------------- привязка plan_id: источник — ответ API модели

const LISTING_NO_42 = `<div id="planner_subobjects"><a class="planner_subobjects_listing_item" data-plan_id="1" href="#">Основная</a></div>`;

function cookieCtx(opts: { listing: string; planEcho?: string; model?: Record<string, unknown>; byPlan?: Record<string, Partial<LoadedModel>> }): ServerContext {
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
    plannerPage: async () => opts.listing,
    loadModel: loadModel as never,
    deps: { loadModel },
  });
}

test("503: project_open — планировка из cookie проходит привязку по ответу API модели (перечень не читается)", async () => {
  withCookies([{ name: "object_id", value: "123" }, { name: "object_plan_id", value: "42" }]);
  let plannerGets = 0;
  let modelGets = 0;
  const loadModel = async (_s: unknown, _oid: unknown, pid: string): Promise<LoadedModel> => {
    modelGets++;
    return { object_id: "123", plan_id: pid, save_id: "5", units: "cm", data_empty: false, model: withPair(fixtureModel(), "123", pid) };
  };
  const ctx = new ServerContext({
    plannerPage: async () => {
      plannerGets++;
      // перечень заведомо БЕЗ плана 42 (источник из cookie — не доказательство)
      return LISTING_NO_42;
    },
    loadModel: loadModel as never,
    deps: { loadModel },
  });
  const open = projectTools(ctx)["project_open"]!;
  const res = JSON.parse(text(await open.handler({ object_id: "123" }))) as { project: { planId: string }; warnings: string[] };
  assert.equal(plannerGets, 0, "перечень страницы /planner/ не используется как источник привязки (504)");
  assert.equal(modelGets, 1, "ОДИН GET модели: привязка и открытие — один и тот же проверенный снимок (505 №4)");
  assert.equal(res.project.planId, "42");
});

test("504: cookie на чужой объект + явный валидный plan_id — открывается (ложного NOT_FOUND нет)", async () => {
  // cookie указывает на другой объект (999/42), запрошена пара 123/777:
  // ответ API модели отдаёт ИМЕННО запрошенную пару независимо от cookie
  withCookies([{ name: "object_id", value: "999" }, { name: "object_plan_id", value: "42" }]);
  let requested: Array<[string, string]> = [];
  const loadModel = async (_s: unknown, oid: string, pid: string): Promise<LoadedModel> => {
    requested.push([oid, pid]);
    return { object_id: oid, plan_id: pid, save_id: "5", units: "cm", data_empty: false, model: withPair(fixtureModel(), oid, pid) };
  };
  const cookieFor = (name: string, value: string) => ({ name, value, domain: "remplanner.ru", path: "/", expires: Math.floor(Date.now() / 1000) + 3600 });
  const ctx = new ServerContext({
    plannerPage: async () => {
      throw new Error("перечень не должен читаться");
    },
    loadModel: loadModel as never,
    deps: { loadModel },
    // 505 №8: переключение подменено (переход на копии сессии)
    switchSessionObject: (async (_s: unknown, oid: string) => ({
      cookies: [cookieFor("object_id", oid), cookieFor("object_plan_id", "42")],
      planId: "42",
    })) as never,
  });
  const open = projectTools(ctx)["project_open"]!;
  const res = JSON.parse(text(await open.handler({ object_id: "123", plan_id: "777" }))) as { project: { planId: string }; warnings: string[] };
  assert.equal(res.project.planId, "777");
  assert.ok(!res.warnings.some((w) => w.includes("NOT_FOUND")));
  assert.deepEqual(requested[0], ["123", "777"]);
});

test("504: чужой plan_id для объекта — отказ по телу модели (echo запрошенной пары не обманывает)", async () => {
  // проба 504 (шаг 3): сервер отдаёт план по plan_id БЕЗ учёта object_id —
  // echo запрошенной пары, но тело модели несёт id другого объекта
  withCookies([{ name: "object_id", value: "123" }, { name: "object_plan_id", value: "42" }]);
  const foreign = fixtureModel() as unknown as Record<string, unknown>;
  const ctx = cookieCtx({ listing: LISTING_NO_42, byPlan: { "42": { model: { ...foreign, id: "999", plan_id: "42" } } } });
  const open = projectTools(ctx)["project_open"]!;
  const res = JSON.parse(text(await open.handler({ object_id: "123" }))) as { code?: string; details?: { reason?: string } };
  assert.equal(res.code, "NOT_FOUND", "план другого объекта отклонён");
  assert.equal(res.details?.reason, "model_body_mismatch");
});

test("504: echo другой пары object/plan — NOT_FOUND (fail-closed сохранён)", async () => {
  withCookies([{ name: "object_id", value: "123" }, { name: "object_plan_id", value: "42" }]);
  const ctx = cookieCtx({ listing: LISTING_NO_42, byPlan: { "42": { object_id: "777" } } });
  const open = projectTools(ctx)["project_open"]!;
  const res = JSON.parse(text(await open.handler({ object_id: "123" }))) as { code?: string; details?: { reason?: string } };
  assert.equal(res.code, "NOT_FOUND");
  assert.equal(res.details?.reason, "plan_pair_mismatch");
});

test("504: пустая модель при числовом save_id>0 — NOT_FOUND (несуществующий plan_id, 468-1); save_id=0 — открывается", async () => {
  withCookies([]);
  const open = projectTools(cookieCtx({ listing: LISTING_NO_42, byPlan: { "42": { data_empty: true, model: {}, save_id: "9" } } }))["project_open"]!;
  const bad = JSON.parse(text(await open.handler({ object_id: "123", plan_id: "42" }))) as { code?: string; details?: { reason?: string } };
  assert.equal(bad.code, "NOT_FOUND");
  assert.equal(bad.details?.reason, "empty_unconfirmed");
  const okCtx = cookieCtx({ listing: LISTING_NO_42, byPlan: { "42": { data_empty: true, model: {}, save_id: "0" } } });
  const good = JSON.parse(text(await projectTools(okCtx)["project_open"]!.handler({ object_id: "123", plan_id: "42" }))) as { project: { planId: string } };
  assert.equal(good.project.planId, "42", "никогда не сохранявшийся проект открывается пустым");
});

test("505 №7: project_open — явный plan_id «1» при cookie того же объекта открывает план 1, а не cookie-план", async () => {
  withCookies([{ name: "object_id", value: "123" }, { name: "object_plan_id", value: "42" }]);
  let requested = "";
  const loadModel = async (_s: unknown, _oid: unknown, pid: string): Promise<LoadedModel> => {
    requested = pid;
    return { object_id: "123", plan_id: pid, save_id: "5", units: "cm", data_empty: false, model: withPair(fixtureModel(), "123", pid) };
  };
  const ctx = new ServerContext({ loadModel: loadModel as never, deps: { loadModel } });
  const open = projectTools(ctx)["project_open"]!;
  const res = JSON.parse(text(await open.handler({ object_id: "123", plan_id: "1" }))) as { project: { planId: string } };
  assert.equal(requested, "1", "привязка проверяется по явной паре 123/1, а не по подменённой cookie");
  assert.equal(res.project.planId, "1");
});

test("503: project_open — cookie другого объекта: план «1», страница перечня не читается", async () => {
  // 508 №8: аккаунтная сессия с cookie другого объекта переключается штатно;
  // сервер подтвердил объект, но план не выставил (нет object_plan_id) —
  // план прежнего объекта «42» НЕ подставляется, берётся «1», перечень
  // страницы /planner/ не читается
  withCookies([{ name: "object_id", value: "999" }, { name: "object_plan_id", value: "42" }]);
  let plannerGets = 0;
  const loadModel = async (_s: unknown, _oid: unknown, pid: string): Promise<LoadedModel> => {
    return { object_id: "123", plan_id: pid, save_id: "5", units: "cm", data_empty: false, model: withPair(fixtureModel(), "123", pid) };
  };
  const ctx = new ServerContext({
    plannerPage: async () => {
      plannerGets++;
      return LISTING_NO_42;
    },
    loadModel: loadModel as never,
    deps: { loadModel },
    switchSessionObject: (async () => ({
      cookies: [{ name: "object_id", value: "123", domain: "remplanner.ru", path: "/", expires: Math.floor(Date.now() / 1000) + 3600 }],
      planId: "",
    })) as never,
  });
  const open = projectTools(ctx)["project_open"]!;
  const res = JSON.parse(text(await open.handler({ object_id: "123" }))) as { project: { planId: string } };
  assert.equal(plannerGets, 0);
  assert.equal(res.project.planId, "1");
});

// -------------------------------------------------- выбор слоя render_plan

type FakeEl = {
  getBoundingClientRect: () => { width: number; height: number };
  childElementCount?: number;
  id?: string;
  getAttribute?: (name: string) => string | null;
  querySelectorAll?: (sel: string) => FakeEl[];
};


function fakeDocument(opts: {
  main?: FakeEl | null;
  wrapper?: (FakeEl & { svgs?: FakeEl[] }) | null;
  canvases?: FakeEl[];
}): void {
  const g = globalThis as unknown as { document?: unknown };
  g.document = {
    querySelector: (sel: string) => {
      if (sel === "#main_svg") return opts.main ?? null;
      if (sel === "#canvas_v2_wrapper") return opts.wrapper ?? null;
      return null;
    },
    querySelectorAll: (sel: string) => (sel === "canvas" ? opts.canvases ?? [] : []),
  };
}

function withFakeDom(fn: () => void): void {
  const g = globalThis as unknown as { document?: unknown };
  const prev = g.document;
  try {
    fn();
  } finally {
    g.document = prev;
  }
}

const el = (w: number, h: number, childElementCount = 2, attrs: { id?: string; cls?: string } = {}): FakeEl => ({
  getBoundingClientRect: () => ({ width: w, height: h }),
  childElementCount,
  id: attrs.id,
  getAttribute: (name: string) => (name === "class" ? attrs.cls ?? null : null),
});

test("503: render_plan — приоритет #main_svg даже при большом пустом оверлее", () => {
  withFakeDom(() => {
    fakeDocument({
      main: el(1400, 900),
      wrapper: { getBoundingClientRect: () => ({ width: 0, height: 0 }), querySelectorAll: () => [el(1600, 1000, 1)] },
    });
    assert.deepEqual(pickRenderTargetInPage(), { selector: "#main_svg", index: 0 });
  });
});

test("503: render_plan — маленький #main_svg не выбирается, видимый wrapper берётся", () => {
  withFakeDom(() => {
    fakeDocument({ main: el(50, 20), wrapper: el(1400, 900) });
    assert.deepEqual(pickRenderTargetInPage(), { selector: "#canvas_v2_wrapper", index: 0 });
  });
});

test("503: render_plan — обложка исключена по признакам (class svgCover), план с 3 детьми взят", () => {
  withFakeDom(() => {
    const cover = el(1600, 1000, 1, { id: "svgCover" });
    const plan = el(1200, 800, 3);
    fakeDocument({ wrapper: { getBoundingClientRect: () => ({ width: 0, height: 0 }), querySelectorAll: () => [cover, plan] } });
    assert.deepEqual(pickRenderTargetInPage(), { selector: "#canvas_v2_wrapper svg", index: 1 });
  });
});

test("505 №9: видимый SVG с ЕДИНСТВЕННОЙ группой геометрии выбирается (число детей не признак обложки)", () => {
  withFakeDom(() => {
    // главный слой отсутствует, wrapper нулевой высоты; единственный видимый
    // svg несёт одну группу геометрии (g) со всем планом и не является обложкой
    const plan = el(1600, 1000, 1, { cls: "plan-layer" });
    fakeDocument({ wrapper: { getBoundingClientRect: () => ({ width: 0, height: 0 }), querySelectorAll: () => [plan] } });
    assert.deepEqual(pickRenderTargetInPage(), { selector: "#canvas_v2_wrapper svg", index: 0 });
  });
});

test("505 №9: обложка по class=cover исключена даже будучи единственным кандидатом", () => {
  withFakeDom(() => {
    const cover = el(1600, 1000, 3, { cls: "cover" });
    fakeDocument({ wrapper: { getBoundingClientRect: () => ({ width: 0, height: 0 }), querySelectorAll: () => [cover] } });
    // обложка не план: fallback — canvas (нет) → null
    assert.equal(pickRenderTargetInPage(), null);
  });
});

test("503: render_plan — без svg берётся первый видимый canvas, иначе null", () => {
  withFakeDom(() => {
    fakeDocument({ canvases: [{ getBoundingClientRect: () => ({ width: 50, height: 50 }) }, el(1400, 900)] });
    assert.deepEqual(pickRenderTargetInPage(), { selector: "canvas", index: 1 });
    fakeDocument({});
    assert.equal(pickRenderTargetInPage(), null);
  });
});
