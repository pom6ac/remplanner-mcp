// 510 R2 (major): незавершённое создание handle редактора входит в смену
// поколения workspace. Сценарий ревьюера: у A ещё нет редактора; открытие
// редактора A (openEditor) задержано; пока оно ждёт, завершается project_open(B)
// (editorInternal ещё null — close-барьер не срабатывает). openEditor возвращает
// исправный handle A, проверенный по захваченной паре A, — прежний код кешировал
// его уже в workspace B, и следующий ensureEditor для B возвращал редактор A.
import "./helpers/tmp-home.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ServerContext } from "../../src/server/context.ts";
import { projectTools } from "../../src/server/tools-projects.ts";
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

function fakeEditor(objectId: string, planId: string): EditorLike & { closed: () => boolean } {
  let closed = false;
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
    async close() { closed = true; },
    closed: () => closed,
  };
}

test("510 R2: устаревший handle задержанного openEditor не кешируется в новом поколении", async () => {
  let releaseOpenA: (() => void) | null = null;
  const handleA = fakeEditor("111", "1");
  const loadModel = async (_s: unknown, oid: string, pid: string): Promise<LoadedModel> => ({
    object_id: oid, plan_id: pid, save_id: "5", units: "cm", data_empty: false,
    model: withPair(fixtureModel(), oid, pid),
  });
  const ctx = new ServerContext({
    loadModel: loadModel as never,
    deps: {
      loadModel,
      openEditor: async (_s: unknown, oid: string, _pid: string) => {
        if (oid === "111") {
          await new Promise<void>((r) => { releaseOpenA = r; }); // задержанное открытие редактора A
          return handleA;
        }
        return fakeEditor(oid, _pid);
      },
    } as never,
  });

  const open = projectTools(ctx)["project_open"]!;
  await open.handler({ object_id: "111", plan_id: "1" });
  const ws = ctx.workspace();
  assert.equal(ws.editorOrNull(), null, "редактор A уже открыт до сценария");

  // незавершённое создание handle редактора A
  const pendingEditor = ws.ensureEditor();
  await new Promise((r) => setTimeout(r, 30));
  assert.notEqual(releaseOpenA, null, "openEditor для A не начат");

  // пока openEditor ждёт — завершаем project_open(B): editorInternal ещё null,
  // close-барьер не срабатывает, поколение меняется
  await open.handler({ object_id: "555", plan_id: "7" });
  assert.equal(ws.project!.objectId, "555");

  // handle A вернулся после смены поколения — не кешируется и закрывается
  releaseOpenA!();
  await assert.rejects(pendingEditor, (e: unknown) => (e as { code?: string }).code === "WORKSPACE_GENERATION_CHANGED",
    "устаревший handle A закеширован в workspace B");
  assert.equal(handleA.closed(), true, "устаревший handle A не закрыт");
  assert.equal(ws.editorOrNull(), null, "в workspace B остался редактор A");

  // следующий ensureEditor для B — редактор B, не A
  const editorB = await ws.ensureEditor();
  assert.equal(editorB.objectId, "555", "ensureEditor для B вернул handle A");
});
