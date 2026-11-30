// 512 (микрофикс PR #74, класс 510 R1 на пути сохранения): save-оркестрация,
// начатая в прежнем поколении workspace, не пишет состояние workspace нового
// поколения. Сценарий: открыт A, начинается project_save(A) с ЗАДЕРЖАННЫМ
// editor.save; во время записи применяется project_open(B). Без проверки
// onVerified заменял modelInternal верифицированным ответом сервера по A,
// onSaved сбрасывал историю, project.saveId/dirty писались в устаревший
// проект — workspace B получал геометрию A. Фикс: хост сохранения фиксирует
// поколение при создании, колбэки и оркестрация сверяют его после каждого
// await; устаревший save — WORKSPACE_GENERATION_CHANGED без записи.
// Проверяется геометрия, project, dirty и история B, а не только код ошибки.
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

type FakeServer = { saveId: string; model: Record<string, unknown> };

function fakeEditor(objectId: string, planId: string, server: FakeServer, saveGate: Promise<void> | null, onSaveStart: () => void): EditorLike {
  let lastNormalized: Record<string, unknown> | null = null;
  return {
    objectId,
    planId,
    async normalize(model: unknown) {
      const walls = (model as { walls: Record<string, unknown> }).walls;
      const counters = { walls: Object.keys(walls).length, holes: 0, items: 0, pillars: 0, rigels: 0 };
      lastNormalized = structuredClone(model) as Record<string, unknown>;
      return { model: structuredClone(lastNormalized), rooms: [], before: counters, after: counters };
    },
    async save() {
      onSaveStart();
      if (saveGate) await saveGate; // управляемо незавершённая запись на сайт
      // сервер записал нормализованную копию (как в c2-save-journal)
      server.model = structuredClone(lastNormalized ?? server.model);
      server.saveId = "s2";
      return { ok: true, saveId: server.saveId, conflict: false };
    },
    async renderPng() { return Buffer.from(""); },
    async compatInfo(): Promise<CompatInfo> { return { global_version: "1", planner_version: "3", bundles: [], object_id: objectId, plan_id: planId, present: {} } as unknown as CompatInfo; },
    async close() {},
  };
}

test("512: project_open(B) во время задержанного save A — save отвечает WORKSPACE_GENERATION_CHANGED, workspace B не изменён", async () => {
  // «сервер»: по паре — save_id и последняя записанная модель
  const servers: Record<string, FakeServer> = {
    "111": { saveId: "s1", model: withPair(fixtureModel(), "111", "1") as unknown as Record<string, unknown> },
    "555": { saveId: "5", model: modelB() },
  };
  let saveStarted = false;
  let releaseSave: (() => void) | null = null;
  const savePromiseGate = new Promise<void>((r) => { releaseSave = r; });
  const editorA = fakeEditor("111", "1", servers["111"]!, savePromiseGate, () => { saveStarted = true; });
  const loadModel = async (_s: unknown, oid: string, pid: string): Promise<LoadedModel> => ({
    object_id: oid, plan_id: pid, save_id: servers[oid]!.saveId, units: "cm", data_empty: false,
    model: structuredClone(servers[oid]!.model) as unknown as Record<string, unknown>,
  });
  const ctx = new ServerContext({
    loadModel: loadModel as never,
    deps: {
      loadModel,
      openEditor: async (_s: unknown, oid: string, pid: string) =>
        oid === "111" ? editorA : fakeEditor(oid, pid, servers[oid]!, null, () => {}),
    } as never,
  });
  const open = projectTools(ctx)["project_open"]!;
  await open.handler({ object_id: "111", plan_id: "1" });
  const ws = ctx.workspace();
  await ws.ensureEditor();
  assert.equal(ws.editorOrNull()!.objectId, "111");
  const wallsA = Object.keys(fixtureModel().walls).length;

  // project_save(A): доходит до editor.save и ждёт в нём
  const saving = projectTools(ctx)["project_save"]!.handler({});
  for (let i = 0; i < 100 && !saveStarted; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(saveStarted, true, "editor.save A не начался");

  // во время записи — project_open(B) (close редактора A — мгновенный фейк)
  await open.handler({ object_id: "555", plan_id: "7" });
  assert.equal(ws.project!.objectId, "555", "project_open(B) не применился");
  await ws.ensureEditor();
  const historyStepsB = ws.historyInfo().steps;
  const wallsB = Object.keys((modelB().walls ?? {}) as Record<string, unknown>).length;

  releaseSave!();
  const saveJson = JSON.parse(text(await saving)) as { code?: string; message?: string };
  assert.equal(saveJson.code, "WORKSPACE_GENERATION_CHANGED", `ожидался отказ устаревшего save, получено: ${JSON.stringify(saveJson).slice(0, 200)}`);
  assert.match(saveJson.message ?? "", /рабочая копия нового проекта не изменена/, "в сообщении нет пояснения о неприкосновенности рабочей копии B");

  // геометрия B, project, dirty и история не изменены save из прежнего поколения
  assert.equal(ws.project!.objectId, "555", "project не соответствует B");
  assert.equal(ws.project!.dirty, false, "dirty изменён save из прежнего поколения");
  assert.equal(ws.project!.saveId, "5", "saveId B изменён save из прежнего поколения");
  assert.equal(ws.editorOrNull()!.objectId, "555", "редактор не соответствует B");
  assert.equal(ws.historyInfo().steps, historyStepsB, "история B изменена save из прежнего поколения");
  const modelGet = planTools(ctx)["model_get"]!;
  const compact = JSON.parse(text(await modelGet.handler({}))) as { walls: unknown[] };
  assert.equal(compact.walls.length, wallsB, `workspace B получил геометрию A (${wallsA} стен) вместо своих ${wallsB}`);
});
