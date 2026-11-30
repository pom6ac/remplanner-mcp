// 508: отсутствующий save_id — неопределённая ревизия, а НЕ «никогда не
// сохранявшийся проект» (save_id=0). Прежний код: requireIdField допускает
// пустую строку, emptyUnconfirmed требовал положительный save_id — пустая data
// без save_id открывалась БЕЗ подтверждения пары. Теперь: подтверждение пары
// полным перечнем объекта обязательно, иначе явная ошибка неполного ответа
// (reason missing_save_id).
import "./helpers/tmp-home.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { ServerContext } from "../../src/server/context.ts";
import { projectTools } from "../../src/server/tools-projects.ts";
import { STATE_PATH } from "../../src/config.ts";
import { saveSession } from "../../src/session.ts";
import type { LoadedModel } from "../../src/api.ts";
import type { Model } from "../../src/model/types.ts";

const ROOT = join(import.meta.dirname, "..", "..");

function fixtureModel(): Model {
  const env = JSON.parse(readFileSync(join(ROOT, "tests/fixtures/anon-rect-4000x3000.json"), "utf8")) as { model: Model };
  return structuredClone(env.model);
}

const text = (r: { content: Array<{ type: string; text?: string }> }): string => r.content[0]?.text ?? "";

const LISTING_42 = `<div id="planner_subobjects"><a class="planner_subobjects_listing_item" data-plan_id="42" href="#">B</a></div>`;
const LISTING_NO_42 = `<div id="planner_subobjects"><a class="planner_subobjects_listing_item" data-plan_id="1" href="#">A</a></div>`;

function ctxFor(opts: { listing: string; saveId: string; dataEmpty?: boolean }): ServerContext {
  const loadModel = async (_s: unknown, oid: string, pid: string): Promise<LoadedModel> => ({
    object_id: oid,
    plan_id: pid,
    save_id: opts.saveId,
    units: "cm",
    data_empty: opts.dataEmpty ?? true,
    model: {},
  });
  return new ServerContext({
    plannerPage: async () => opts.listing,
    loadModel: loadModel as never,
    deps: { loadModel },
  });
}

const withCookies = (): void => {
  saveSession(STATE_PATH, {
    cookies: [{ name: "object_id", value: "123", domain: "remplanner.ru", path: "/", expires: Math.floor(Date.now() / 1000) + 3600 }],
    account: true,
  });
};

test("508: пустая data БЕЗ save_id + подтверждение полным перечнем — открывается", async () => {
  withCookies();
  const ctx = ctxFor({ listing: LISTING_42, saveId: "" });
  const res = JSON.parse(text(await projectTools(ctx)["project_open"]!.handler({ object_id: "123", plan_id: "42" }))) as { project?: { planId: string }; code?: string };
  assert.equal(res.code, undefined, "неопределённая ревизия с подтверждением перечня отвергнута");
  assert.equal(res.project?.planId, "42");
});

test("508: пустая data БЕЗ save_id без подтверждения (контекст объекта недоступен) — missing_save_id, не открытие", async () => {
  // сессия без cookie объекта (анонимный режим): перечень чужого объекта
  // подтверждением не служит; прежний код молча открывал проект с
  // неопределённой ревизией
  rmSync(STATE_PATH, { force: true });
  const ctx = ctxFor({ listing: LISTING_42, saveId: "" });
  const res = JSON.parse(text(await projectTools(ctx)["project_open"]!.handler({ object_id: "123", plan_id: "42" }))) as { code?: string; details?: { reason?: string } };
  assert.notEqual(res.code, undefined, "открытие с неопределённой ревизией прошло без подтверждения");
  assert.equal(res.code, "SITE_ERROR");
  assert.equal(res.details?.reason, "missing_save_id");
});

test("508: пустая data БЕЗ save_id, полный перечень без плана — NOT_FOUND (плана нет)", async () => {
  withCookies();
  const ctx = ctxFor({ listing: LISTING_NO_42, saveId: "" });
  const res = JSON.parse(text(await projectTools(ctx)["project_open"]!.handler({ object_id: "123", plan_id: "42" }))) as { code?: string; details?: { reason?: string } };
  assert.equal(res.code, "NOT_FOUND");
  assert.equal(res.details?.reason, "empty_unconfirmed");
});

test("508: пустая data при save_id=0 — прежнее поведение (без подтверждения) сохранено", async () => {
  withCookies();
  const ctx = ctxFor({ listing: LISTING_NO_42, saveId: "0" });
  const res = JSON.parse(text(await projectTools(ctx)["project_open"]!.handler({ object_id: "123", plan_id: "42" }))) as { project?: { planId: string }; code?: string };
  assert.equal(res.code, undefined, "никогда не сохранявшийся проект (save_id=0) отвергнут");
  assert.equal(res.project?.planId, "42");
});
