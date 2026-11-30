// 508 F1 (major): все потенциально падающие вычисления ОТВЕТА project_open —
// включая compactModel — ДО смены workspace. Прежний порядок: modelInternal уже
// заменён моделью B, редактор A закрыт, история и dirty сброшены — и только
// затем compactModel падал на стене без координат (compact.ts обращается к
// wall.p2). Несохранённые правки A терялись. Тест: ошибка формирования ответа
// на том же контексте оставляет модель A, правки, dirty и историю нетронутыми.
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

function withPair(m: Model | Record<string, unknown>, oid: string, pid: string): Record<string, unknown> {
  return { ...m, id: oid, plan_id: pid } as unknown as Record<string, unknown>;
}

const text = (r: { content: Array<{ type: string; text?: string }> }): string => r.content[0]?.text ?? "";

/** Модель B с подтверждённой парой, но стеной БЕЗ p2 — compactModel падает. */
function brokenModelB(): Record<string, unknown> {
  const m = fixtureModel() as unknown as Record<string, unknown>;
  const walls = structuredClone(m.walls) as Record<string, Record<string, unknown>>;
  const first = Object.keys(walls)[0]!;
  delete walls[first]!["p2"];
  return withPair({ ...m, walls }, "555", "7");
}

test("508 F1: ошибка формирования ответа (compactModel) НЕ меняет workspace — правки A сохранены", async () => {
  const loadModel = async (_s: unknown, oid: string, pid: string): Promise<LoadedModel> => ({
    object_id: oid, plan_id: pid, save_id: "5", units: "cm", data_empty: false,
    model: oid === "555" ? brokenModelB() : withPair(fixtureModel(), oid, pid),
  });
  const ctx = new ServerContext({ loadModel: loadModel as never, deps: { loadModel } });
  const open = projectTools(ctx)["project_open"]!;
  // открываем A и вносим несохранённую правку
  await open.handler({ object_id: "111", plan_id: "1" });
  const ws = ctx.workspace();
  ws.apply("test-edit", (m) => {
    const w = Object.values(m.walls)[0]!;
    w.p1 = { x: w.p1.x + 10, y: w.p1.y };
    return null;
  });
  assert.equal(ws.project!.objectId, "111");
  assert.equal(ws.project!.dirty, true, "правка не отмечена dirty");
  const stepsA = ws.historyInfo().steps;
  const snapshotA = JSON.stringify(ws.model);
  // открытие B: модель с неполной стеной — compactModel падает ПОСЛЕ применения
  // (прежний порядок) — ошибка ответа, но workspace обязан остаться A
  const res = JSON.parse(text(await open.handler({ object_id: "555", plan_id: "7" }))) as { code?: string; project?: unknown };
  assert.notEqual(res.code, undefined, "ошибка формирования ответа не surfaced");
  assert.equal(res.project, undefined, "клиенту отдан проект при ошибке ответа");
  // прежнее состояние целиком: проект, модель с правкой, dirty, история
  assert.equal(ctx.workspace().project!.objectId, "111", "workspace сменился на B при ошибке ответа");
  assert.equal(JSON.stringify(ctx.workspace().model), snapshotA, "модель A изменилась при ошибке ответа");
  assert.equal(ctx.workspace().project!.dirty, true, "dirty сброшен при ошибке ответа");
  assert.equal(ctx.workspace().historyInfo().steps, stepsA, "история сброшена при ошибке ответа");
});
