// 510 R1 (major): мутирующая операция (wall_add через applyWalls), начатая в
// прежнем поколении workspace, не применяется к workspace нового поколения.
// Сценарий ревьюера: открыт A (одна стена), начинается открытие пустого B с
// ЗАДЕРЖАННЫМ close редактора A (как в 509-open-generation); во время close
// вызывается wall_add. Клон модели A снимается до ожидания ensureEditor; без
// проверки после close операция получала редактор B, нормализовала стены A и
// записывала их в workspace B (две стены вместо одной, dirty=true).
// Проверяется геометрия B, project и dirty, а не только возвращённая ошибка.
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

test("510 R1: wall_add во время задержанного close — устаревшее поколение отвергнуто, workspace B не изменён", async () => {
  let closeCalls = 0;
  let closeFinished = false;
  let releaseClose: (() => void) | null = null;
  const closePromise = new Promise<void>((r) => { releaseClose = r; });
  const editorA = fakeEditor("111", "1", async () => {
    console.error("WSDBG test close A invoked");
    closeCalls++;
    await closePromise; // управляемо незавершённый close
    closeFinished = true;
  });
  const loadModel = async (_s: unknown, oid: string, pid: string): Promise<LoadedModel> => ({
    object_id: oid, plan_id: pid, save_id: "5", units: "cm", data_empty: false,
    model: oid === "555" ? modelB() : withPair(fixtureModel(), oid, pid),
  });
  const ctx = new ServerContext({
    loadModel: loadModel as never,
    deps: {
      loadModel,
      openEditor: async (_s: unknown, oid: string, pid: string) => fakeEditor(oid, pid, oid === "111" ? editorA.close : async () => {}),
    } as never,
  });

  const open = projectTools(ctx)["project_open"]!;
  await open.handler({ object_id: "111", plan_id: "1" });
  const ws = ctx.workspace();
  await ws.ensureEditor();
  assert.equal(ws.editorOrNull()!.objectId, "111");
  const wallsA = Object.keys(fixtureModel().walls).length;

  // открываем B с задержанным close, не дожидаясь его завершения
  const opening = open.handler({ object_id: "555", plan_id: "7" });
  // ждём НАЧАЛА close прежнего редактора (детерминизм: wall_add обязан
  // стартовать при уже идущей смене поколения, а не до неё)
  for (let i = 0; i < 100 && closeCalls === 0; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(closeCalls, 1, "close прежнего редактора не начат");
  assert.equal(closeFinished, false, "close прежнего редактора завершился сам");
  // во время close — wall_add с корректной отдельно стоящей стеной (мм):
  // операция стартует в поколении A, обязана дождаться конца close (ensureEditor)
  // и после await отвергнуться проверкой поколения (ошибка — результатом вызова)
  const wallAdd = planTools(ctx)["wall_add"]!.handler({ start: { x: 5000, y: 5000 }, end: { x: 8000, y: 5000 }, kind: "partition", material: "pgb" });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(closeFinished, false, "close прежнего редактора завершился сам до wall_add");

  releaseClose!();
  const wallJson = JSON.parse(text(await wallAdd)) as { code?: string };
  assert.equal(wallJson.code, "WORKSPACE_GENERATION_CHANGED", `ожидался отказ устаревшего поколения, получено: ${JSON.stringify(wallJson).slice(0, 160)}`);
  await opening;
  await ws.ensureEditor();

  // геометрия B, project и dirty не изменены мутацией из прежнего поколения
  assert.equal(ws.project!.objectId, "555", "project не соответствует B");
  assert.equal(ws.project!.dirty, false, "dirty установлен мутацией из прежнего поколения");
  assert.equal(ws.editorOrNull()!.objectId, "555", "редактор не соответствует B");
  const modelGet = planTools(ctx)["model_get"]!;
  const compact = JSON.parse(text(await modelGet.handler({}))) as { walls: unknown[] };
  const wallsB = Object.keys((modelB().walls ?? {}) as Record<string, unknown>).length;
  assert.equal(compact.walls.length, wallsB, `workspace B получил стены A (${wallsA}) вместо своих ${wallsB}`);
  assert.notEqual(compact.walls.length, wallsA + 1, "в workspace B записана мутация из прежнего поколения");
});
