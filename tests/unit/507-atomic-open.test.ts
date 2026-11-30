// 505 №4 (major): открытие атомарно — проверяется и применяется ОДИН
// LoadedModel. Раньше при ошибке привязки-GET обработчик продолжал открытие,
// и Workspace.open заново читал и принимал другой снимок без проверки пары:
// временный сбой первого GET + чужая модель во втором заменяли рабочую копию,
// историю и MCP отдавал чужую модель. Теперь: единственный снимок проходит
// проверку пары до всякой мутации и тот же снимок применяется в ctx.open.
import "./helpers/tmp-home.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ServerContext } from "../../src/server/context.ts";
import { projectTools } from "../../src/server/tools-projects.ts";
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

const text = (r: { content: Array<{ type: string; text?: string }> }): string => r.content[0]?.text ?? "";

function loadOk(_s: unknown, oid: string, pid: string): Promise<LoadedModel> {
  return Promise.resolve({ object_id: oid, plan_id: pid, save_id: "5", units: "cm", data_empty: false, model: withPair(fixtureModel(), oid, pid) });
}

test("505 №4: сбой единственного GET — прежний workspace (модель, история, dirty) сохранён", async () => {
  const loadModel = async (s: unknown, oid: string, pid: string): Promise<LoadedModel> => {
    if (pid === "777") throw new Error("временно недоступен");
    return loadOk(s, oid, pid);
  };
  const ctx = new ServerContext({ loadModel: loadModel as never, deps: { loadModel } });
  const open = projectTools(ctx)["project_open"]!;
  await open.handler({ object_id: "123", plan_id: "1" });
  const ws = ctx.workspace();
  const modelBefore = JSON.stringify(ws.model);
  const historyBefore = JSON.stringify(ws.historyInfo());
  ws.project!.dirty = true; // несохранённые правки
  const res = JSON.parse(text(await open.handler({ object_id: "123", plan_id: "777" }))) as { code?: string };
  assert.equal(res.code, "INTERNAL", "открытие отменено (fail-closed), а не продолжено со вторым GET");
  assert.equal(JSON.stringify(ws.model), modelBefore, "модель прежнего проекта заменена");
  assert.equal(ws.project!.planId, "1");
  assert.equal(ws.project!.objectId, "123");
  assert.equal(ws.project!.dirty, true, "dirty сброшен");
  assert.equal(JSON.stringify(ws.historyInfo()), historyBefore, "история сброшена");
});

test("505 №4: чужой снимок во «втором GET» не применяется — второго GET нет", async () => {
  // сценарий из ревью: первый GET упал, второй вернул модель с ЧУЖИМ
  // положительным id. Снимок один: упал — открытие отменено, чужой id не
  // попадает в рабочую копию ни в каком виде.
  let calls = 0;
  const loadModel = async (s: unknown, oid: string, pid: string): Promise<LoadedModel> => {
    calls++;
    if (pid === "777") throw new Error("временно недоступен");
    return loadOk(s, oid, pid);
  };
  const ctx = new ServerContext({ loadModel: loadModel as never, deps: { loadModel } });
  const open = projectTools(ctx)["project_open"]!;
  await open.handler({ object_id: "123", plan_id: "1" });
  const ws = ctx.workspace();
  const modelBefore = JSON.stringify(ws.model);
  const res = JSON.parse(text(await open.handler({ object_id: "123", plan_id: "777" }))) as { code?: string };
  assert.equal(res.code, "INTERNAL");
  assert.equal(calls, 2, "в рамках неудавшегося открытия второго GET нет (по одному на каждое открытие)");
  assert.equal(JSON.stringify(ws.model), modelBefore, "чужая модель (id 888) попала в рабочую копию");
  assert.equal(ws.project!.objectId, "123");
});

test("505 №4: успешное открытие применяет ровно тот снимок, что прошёл проверку пары (один GET)", async () => {
  let gets = 0;
  const loadModel = async (s: unknown, oid: string, pid: string): Promise<LoadedModel> => {
    gets++;
    return loadOk(s, oid, pid);
  };
  const ctx = new ServerContext({ loadModel: loadModel as never, deps: { loadModel } });
  const open = projectTools(ctx)["project_open"]!;
  const res = JSON.parse(text(await open.handler({ object_id: "123", plan_id: "42" }))) as { project: { planId: string; saveId: string } };
  assert.equal(gets, 1, "привязка и открытие — один GET");
  assert.equal(res.project.planId, "42");
  assert.equal(res.project.saveId, "5");
});

test("505 №4: echo другой пары на единственном снимке — NOT_FOUND, прежний workspace не тронут", async () => {
  const loadModel = async (_s: unknown, _oid: string, pid: string): Promise<LoadedModel> =>
    ({ object_id: "123", plan_id: pid === "1" ? "1" : "42", save_id: "5", units: "cm", data_empty: false, model: withPair(fixtureModel(), "123", pid === "1" ? "1" : "42") });
  const ctx = new ServerContext({ loadModel: loadModel as never, deps: { loadModel } });
  const open = projectTools(ctx)["project_open"]!;
  await open.handler({ object_id: "123", plan_id: "1" });
  const ws = ctx.workspace();
  const modelBefore = JSON.stringify(ws.model);
  const res = JSON.parse(text(await open.handler({ object_id: "123", plan_id: "777" }))) as { code?: string; details?: { reason?: string } };
  assert.equal(res.code, "NOT_FOUND");
  assert.equal(res.details?.reason, "plan_pair_mismatch");
  assert.equal(JSON.stringify(ws.model), modelBefore, "модель прежнего проекта заменена чужим снимком");
});
