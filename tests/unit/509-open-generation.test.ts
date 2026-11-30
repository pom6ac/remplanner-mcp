// 508 F2 (major): смена поколения workspace атомарна. Пока выполняется await
// закрытия редактора A, прежний код уже держал modelInternal = B, а project,
// история и редактор — A: параллельный model_get(raw) читал B, операции
// редактора видели A. Теперь прежнее состояние целиком живёт до завершения
// close, а операции редактора (ensureEditor) сериализованы со сменой поколения.
import "./helpers/tmp-home.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ServerContext } from "../../src/server/context.ts";
import { projectTools } from "../../src/server/tools-projects.ts";
import { planTools } from "../../src/server/tools-plan.ts";
import type { LoadedModel } from "../../src/api.ts";
import type { Model } from "../../src/model/types.ts";
import type { EditorLike } from "../../src/workspace.ts";
import type { CompatInfo } from "../../src/editor/adapter.ts";

const ROOT = join(import.meta.dirname, "..", "..");

function fixtureModel(): Model {
  const env = JSON.parse(readFileSync(join(ROOT, "tests/fixtures/anon-rect-4000x3000.json"), "utf8")) as { model: Model };
  return structuredClone(env.model);
}

function withPair(m: Model | Record<string, unknown>, oid: string, pid: string): Record<string, unknown> {
  return { ...m, id: oid, plan_id: pid } as unknown as Record<string, unknown>;
}

const text = (r: { content: Array<{ type: string; text?: string }> }): string => r.content[0]?.text ?? "";

/** Модель B — та же пара 555/7, стен на одну меньше (читается model_get). */
function modelB(): Record<string, unknown> {
  const m = fixtureModel() as unknown as Record<string, unknown>;
  const walls = structuredClone(m.walls) as Record<string, Record<string, unknown>>;
  delete walls[Object.keys(walls)[0]!];
  return withPair({ ...m, walls }, "555", "7");
}

function fakeEditor(objectId: string, planId: string, close: () => Promise<void>): EditorLike {
  return {
    objectId,
    planId,
    async normalize(model: unknown) {
      const walls = (model as { walls: Record<string, unknown> }).walls;
      return { model: structuredClone(model) as Record<string, unknown>, rooms: [], before: { walls: Object.keys(walls).length, holes: 0, items: 0 }, after: { walls: Object.keys(walls).length, holes: 0, items: 0 } };
    },
    async save() { return { ok: true, saveId: "s2", conflict: false }; },
    async renderPng() { return Buffer.from(""); },
    async compatInfo(): Promise<CompatInfo> { return { global_version: "1", planner_version: "3", bundles: [], object_id: objectId, plan_id: planId, present: {} } as unknown as CompatInfo; },
    close,
  };
}

test("508 F2: при незавершённом close читается ПРЕЖНЕЕ состояние; операции редактора ждут смены поколения", async () => {
  let closeCalls = 0;
  let closeFinished = false;
  let releaseClose: (() => void) | null = null;
  const closePromise = new Promise<void>((r) => { releaseClose = r; });
  const editorA = fakeEditor("111", "1", async () => {
    closeCalls++;
    await closePromise; // управляемо незавершённый close
    closeFinished = true;
  });  const loadModel = async (_s: unknown, oid: string, pid: string): Promise<LoadedModel> => ({
    object_id: oid, plan_id: pid, save_id: "5", units: "cm", data_empty: false,
    model: oid === "555" ? modelB() : withPair(fixtureModel(), oid, pid),
  });
  const ctx = new ServerContext({
    loadModel: loadModel as never,
    deps: {
      loadModel,
      // редактор B открывается только ПОСЛЕ завершения close прежнего
      openEditor: async (_s: unknown, oid: string, pid: string) => {
        // редактор B открывается только ПОСЛЕ завершения close прежнего
        if (oid === "555") assert.ok(closeFinished, "редактор B открыт до завершения close прежнего");
        // для пары 111 — управляемо незавершённый close, для 555 — обычный
        return fakeEditor(oid, pid, oid === "111" ? editorA.close : async () => {});
      },
    } as never,
  });

  const open = projectTools(ctx)["project_open"]!;
  await open.handler({ object_id: "111", plan_id: "1" });
  const ws = ctx.workspace();
  await ws.ensureEditor();
  assert.equal(ws.editorOrNull()!.objectId, "111");

  const modelGet = planTools(ctx)["model_get"]!;
  const wallsA = Object.keys(fixtureModel().walls).length;

  // запускаем открытие B, не дожидаясь завершения close
  const opening = open.handler({ object_id: "555", plan_id: "7" });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(closeCalls, 1, "close прежнего редактора не начат");
  assert.equal(closeFinished, false, "close прежнего редактора завершился сам");

  // пока close не завершён — чтение видит ПРЕЖНЕЕ состояние целиком
  assert.equal(ws.project!.objectId, "111", "project сменился до завершения close");
  const compact = JSON.parse(text(await modelGet.handler({}))) as { walls: unknown[] };
  assert.equal(compact.walls.length, wallsA, "model_get во время close вернул модель B");
  const raw = JSON.parse(text(await modelGet.handler({ detail: "full" }))) as { walls: Record<string, unknown> };
  assert.equal(Object.keys(raw.walls).length, wallsA, "model_get(raw) во время close вернул модель B");

  // операция редактора во время close — ждёт завершения смены поколения
  let editorReady = false;
  const editorOp = ws.ensureEditor().then((e) => { editorReady = true; return e; });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(editorReady, false, "операция редактора началась во время незавершённого close");

  releaseClose!();
  const editorB = await editorOp;
  await opening;
  assert.equal(ws.project!.objectId, "555", "после завершения close состояние B не применено");
  assert.equal(editorB.objectId, "555", "после смены поколения редактор не открыт для B");
});
