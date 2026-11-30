// 503: тесты на новое поведение — resolvePlanId (явный plan_id, cookie
// object_plan_id при совпадении object_id, иначе «1»), проверка привязки
// object_id ↔ plan_id для планировки, выбранной из cookie (P1, PR #70 —
// выбор из cookie не должен обходить assertPlanInListing), и выбор слоя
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
  // явный «1» (умолчание) тоже замещается cookie
  assert.equal(ctx.resolvePlanId("123", "1"), "42");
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

// ------------------------------- привязка plan_id из cookie не обходится

const LISTING_NO_42 = `<div id="planner_subobjects"><a class="planner_subobjects_listing_item" data-plan_id="1" href="#">Основная</a></div>`;

function cookieCtx(opts: { listing: string; planEcho?: string }): ServerContext {
  return new ServerContext({
    plannerPage: async () => opts.listing,
    deps: {
      async loadModel(_s, _oid, pid): Promise<LoadedModel> {
        return { object_id: "123", plan_id: opts.planEcho ?? pid, save_id: "5", units: "cm", data_empty: false, model: fixtureModel() as unknown as Record<string, unknown> };
      },
    },
  });
}

test("503: project_open — планировка из cookie проходит проверку привязки (в перечне — открывается)", async () => {
  withCookies([{ name: "object_id", value: "123" }, { name: "object_plan_id", value: "42" }]);
  let plannerGets = 0;
  const ctx = new ServerContext({
    plannerPage: async () => {
      plannerGets++;
      return `<div id="planner_subobjects"><a class="planner_subobjects_listing_item" data-plan_id="1" href="#">Основная</a><a class="planner_subobjects_listing_item" data-plan_id="42" href="#">Вариант</a></div>`;
    },
    deps: {
      async loadModel(_s, _oid, pid): Promise<LoadedModel> {
        return { object_id: "123", plan_id: pid, save_id: "5", units: "cm", data_empty: false, model: fixtureModel() as unknown as Record<string, unknown> };
      },
    },
  });
  const open = projectTools(ctx)["project_open"]!;
  const res = JSON.parse(text(await open.handler({ object_id: "123" }))) as { project: { planId: string }; warnings: string[] };
  assert.equal(plannerGets, 1, "планировка из cookie проверяется по перечню");
  assert.equal(res.project.planId, "42");
});

test("503: project_open — plan из cookie не входит в перечень → NOT_FOUND, обхода нет", async () => {
  withCookies([{ name: "object_id", value: "123" }, { name: "object_plan_id", value: "42" }]);
  const ctx = cookieCtx({ listing: LISTING_NO_42 });
  const open = projectTools(ctx)["project_open"]!;
  const res = JSON.parse(text(await open.handler({ object_id: "123" }))) as { code?: string };
  assert.equal(res.code, "NOT_FOUND");
});

test("503: project_open — cookie другого объекта: план «1», страница перечня не читается", async () => {
  withCookies([{ name: "object_id", value: "999" }, { name: "object_plan_id", value: "42" }]);
  let plannerGets = 0;
  const ctx = new ServerContext({
    plannerPage: async () => {
      plannerGets++;
      return LISTING_NO_42;
    },
    deps: {
      async loadModel(_s, _oid, pid): Promise<LoadedModel> {
        return { object_id: "123", plan_id: pid, save_id: "5", units: "cm", data_empty: false, model: fixtureModel() as unknown as Record<string, unknown> };
      },
    },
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

const el = (w: number, h: number, childElementCount = 2): FakeEl => ({
  getBoundingClientRect: () => ({ width: w, height: h }),
  childElementCount,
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

test("503: render_plan — пустой слой-обложка (1 ребёнок) исключён, берётся непустой svg", () => {
  withFakeDom(() => {
    const cover = el(1600, 1000, 1);
    const plan = el(1200, 800, 3);
    fakeDocument({ wrapper: { getBoundingClientRect: () => ({ width: 0, height: 0 }), querySelectorAll: () => [cover, plan] } });
    assert.deepEqual(pickRenderTargetInPage(), { selector: "#canvas_v2_wrapper svg", index: 1 });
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
