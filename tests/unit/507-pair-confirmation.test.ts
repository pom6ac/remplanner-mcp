// 505 №5/№6 (major): привязка не считается доказанной при отсутствующем/
// нулевом id объекта в теле модели или при пустом теле — echo повторяет
// запрос даже для чужого плана (проба 504, шаг 3). Нужно независимое
// подтверждение конкретной пары из ПРОВЕРЕННОГО контекста объекта
// (cookie object_id == запрошенному после перехода «открыть», план — в
// ПОЛНОМ перечне страницы /planner/ этого объекта), иначе явный отказ
// «пара не подтверждена». Пустой существующий вариант открывается,
// отсутствующий — NOT_FOUND.
import "./helpers/tmp-home.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { ServerContext } from "../../src/server/context.ts";
import { projectTools } from "../../src/server/tools-projects.ts";
import { McpError } from "../../src/errors.ts";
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

const LISTING_42 = `<div id="planner_subobjects"><a class="planner_subobjects_listing_item" data-floor_id="1" data-plan_id="1" href="#">A</a><a class="planner_subobjects_listing_item" data-plan_id="42" href="#">B</a></div>`;
const LISTING_NO_42 = `<div id="planner_subobjects"><a class="planner_subobjects_listing_item" data-floor_id="1" data-plan_id="1" href="#">A</a></div>`;

/** Контекст: echo пары запрошенный; тело — opts.model (id в теле можно задать). */
function ctxFor(opts: { listing: string; model?: Record<string, unknown>; dataEmpty?: boolean; saveId?: string; plannerThrows?: boolean | "timeout" }): ServerContext {
  const loadModel = async (_s: unknown, oid: string, pid: string): Promise<LoadedModel> => ({
    object_id: oid,
    plan_id: pid,
    save_id: opts.saveId ?? "7",
    units: "cm",
    data_empty: opts.dataEmpty ?? false,
    model: opts.model ?? (fixtureModel() as unknown as Record<string, unknown>),
  });
  return new ServerContext({
    plannerPage: async () => {
      if (opts.plannerThrows === "timeout") throw new McpError("TIMEOUT", "таймаут запроса /planner/");
      if (opts.plannerThrows) throw new Error("сеть недоступна");
      return opts.listing;
    },
    loadModel: loadModel as never,
    deps: { loadModel },
  });
}

test("505 №6: пустой СУЩЕСТВУЮЩИЙ вариант (save_id>0) с подтверждением перечня — открывается", async () => {
  withCookies([{ name: "object_id", value: "123" }, { name: "object_plan_id", value: "42" }]);
  const ctx = ctxFor({ listing: LISTING_42, dataEmpty: true, model: {} });
  const res = JSON.parse(text(await projectTools(ctx)["project_open"]!.handler({ object_id: "123", plan_id: "42" }))) as { project?: { planId: string }; code?: string };
  assert.equal(res.code, undefined, "пустой существующий вариант отвергнут");
  assert.equal(res.project?.planId, "42");
});

test("505 №6: пустой ОТСУТСТВУЮЩИЙ вариант (нет в перечне) — NOT_FOUND", async () => {
  withCookies([{ name: "object_id", value: "123" }, { name: "object_plan_id", value: "42" }]);
  const ctx = ctxFor({ listing: LISTING_NO_42, dataEmpty: true, model: {} });
  const res = JSON.parse(text(await projectTools(ctx)["project_open"]!.handler({ object_id: "123", plan_id: "42" }))) as { code?: string; details?: { reason?: string } };
  assert.equal(res.code, "NOT_FOUND");
  assert.equal(res.details?.reason, "empty_unconfirmed");
});

test("505 №5: непустое тело с нулевым id объекта + подтверждение перечнем — открывается", async () => {
  withCookies([{ name: "object_id", value: "123" }, { name: "object_plan_id", value: "42" }]);
  const ctx = ctxFor({ listing: LISTING_42, model: { ...fixtureModel(), id: "0", plan_id: "42" } as unknown as Record<string, unknown> });
  const res = JSON.parse(text(await projectTools(ctx)["project_open"]!.handler({ object_id: "123", plan_id: "42" }))) as { project?: { planId: string }; code?: string };
  assert.equal(res.code, undefined, "нулевой id с подтверждением перечня отвергнут");
  assert.equal(res.project?.planId, "42");
});

test("505 №5: тело без id пары + НЕТ подтверждения (cookie чужого объекта) — «пара не подтверждена»", async () => {
  // 508 №8: у аккаунтной сессии cookie чужого объекта вызывает обязательное
  // переключение (сбой — завершение операции), поэтому сценарий «контекст
  // объекта не подтверждает пару» проверяется на сессии БЕЗ cookie объекта
  // (перечень чужого объекта недоступен — подтверждением не служит)
  rmSync(STATE_PATH, { force: true });
  const ctx = ctxFor({ listing: LISTING_42, model: { ...fixtureModel(), id: "", plan_id: "" } as unknown as Record<string, unknown> });
  const res = JSON.parse(text(await projectTools(ctx)["project_open"]!.handler({ object_id: "123", plan_id: "42" }))) as { code?: string; details?: { reason?: string } };
  assert.equal(res.code, "NOT_FOUND", "echo+пустые id считались привязкой (открывалась чужая модель)");
  assert.equal(res.details?.reason, "pair_unconfirmed");
});

test("505 №5: перечень не прочитан (сеть, не-McpError) — SITE_ERROR, не NOT_FOUND (508 №6)", async () => {
  withCookies([{ name: "object_id", value: "123" }, { name: "object_plan_id", value: "42" }]);
  const ctx = ctxFor({ listing: LISTING_42, plannerThrows: true, model: { ...fixtureModel(), id: "0", plan_id: "42" } as unknown as Record<string, unknown> });
  const res = JSON.parse(text(await projectTools(ctx)["project_open"]!.handler({ object_id: "123", plan_id: "42" }))) as { code?: string; details?: { reason?: string } };
  // 508 №6: сетевой сбой чтения перечня — исходный безопасный код, отказ от открытия сохранён
  assert.equal(res.code, "SITE_ERROR");
  assert.equal(res.details?.reason, undefined);
});

test("508 №6: перечень не прочитан (таймаут McpError) — исходный код TIMEOUT, не NOT_FOUND", async () => {
  withCookies([{ name: "object_id", value: "123" }, { name: "object_plan_id", value: "42" }]);
  const ctx = ctxFor({ listing: LISTING_42, plannerThrows: "timeout", model: { ...fixtureModel(), id: "0", plan_id: "42" } as unknown as Record<string, unknown> });
  const res = JSON.parse(text(await projectTools(ctx)["project_open"]!.handler({ object_id: "123", plan_id: "42" }))) as { code?: string };
  assert.equal(res.code, "TIMEOUT");
});

test("508 №6: неполный перечень (обрезанный контейнер) — отдельный код listing_incomplete", async () => {
  withCookies([{ name: "object_id", value: "123" }, { name: "object_plan_id", value: "42" }]);
  // план 42 есть, но контейнер не закрыт — полнота не доказана
  const partial = `<div id="planner_subobjects"><a class="planner_subobjects_listing_item" data-plan_id="42" href="#">B</a>`;
  const ctx = ctxFor({ listing: partial, dataEmpty: true, model: {} });
  const res = JSON.parse(text(await projectTools(ctx)["project_open"]!.handler({ object_id: "123", plan_id: "42" }))) as { code?: string; details?: { reason?: string } };
  assert.notEqual(res.code, "NOT_FOUND");
  assert.equal(res.code, "SITE_ERROR");
  assert.equal(res.details?.reason, "listing_incomplete");
});

test("505 №5/№6: чужие положительные id тела по-прежнему model_body_mismatch", async () => {
  withCookies([{ name: "object_id", value: "123" }, { name: "object_plan_id", value: "42" }]);
  const ctx = ctxFor({ listing: LISTING_42, model: { ...fixtureModel(), id: "888", plan_id: "42" } as unknown as Record<string, unknown> });
  const res = JSON.parse(text(await projectTools(ctx)["project_open"]!.handler({ object_id: "123", plan_id: "42" }))) as { code?: string; details?: { reason?: string } };
  assert.equal(res.code, "NOT_FOUND");
  assert.equal(res.details?.reason, "model_body_mismatch");
});
