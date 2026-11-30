// 508 F5 (major): в офлайн-режиме (REMPLANNER_OFFLINE_FIXTURE) project_open
// ОСТАНАВЛИВАЕТСЯ до ЛЮБЫХ сетевых операций. Прежний код проглатывал AUTH_REQUIRED
// от ctx.session() широким catch и вызывал реальный loadModel с пустыми cookies —
// GET с указанными ID уходил в сеть даже в офлайне. Тест: ноль вызовов транспорта
// до и после чтения фикстуры (model_get), project_open — явный AUTH_REQUIRED.
import "./helpers/tmp-home.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ServerContext } from "../../src/server/context.ts";
import { projectTools } from "../../src/server/tools-projects.ts";
import { planTools } from "../../src/server/tools-plan.ts";

const ROOT = join(import.meta.dirname, "..", "..");
const FIXTURE = join(ROOT, "tests/fixtures/anon-rect-4000x3000.json");

const text = (r: { content: Array<{ type: string; text?: string }> }): string => r.content[0]?.text ?? "";

function offlineCtx(): ServerContext {
  return new ServerContext({ offlineFixture: FIXTURE });
}

/** Счётчик транспорта: любой вызов fetch — ошибка теста. */
function installNoTransport(): { calls: () => number } {
  let calls = 0;
  globalThis.fetch = (async (): Promise<Response> => {
    calls++;
    throw new Error("транспорт вызван в офлайн-режиме");
  }) as typeof fetch;
  return { calls: () => calls };
}

function restoreTransport(): void {
  delete (globalThis as { fetch?: unknown }).fetch;
}

test("508 F5: project_open в офлайне — AUTH_REQUIRED до сетевых операций, 0 вызовов транспорта", async () => {
  const t = installNoTransport();
  try {
    const ctx = offlineCtx();
    const open = projectTools(ctx)["project_open"]!;
    const res = JSON.parse(text(await open.handler({ object_id: "123", plan_id: "1" }))) as { code?: string; message?: string };
    assert.equal(res.code, "AUTH_REQUIRED", `project_open в офлайне не остановлен: ${res.code}`);
    assert.equal(t.calls(), 0, "транспорт вызван при project_open в офлайне");
  } finally {
    restoreTransport();
  }
});

test("508 F5: чтение фикстуры (model_get) в офлайне — 0 вызовов транспорта", async () => {
  const t = installNoTransport();
  try {
    const ctx = offlineCtx();
    const get = planTools(ctx)["model_get"]!;
    const res = JSON.parse(text(await get.handler({}))) as { walls?: unknown[] };
    assert.ok(res.walls !== undefined, "модель фикстуры не прочитана");
    assert.equal(t.calls(), 0, "транспорт вызван при чтении фикстуры");
    // модель фикстуры не подменяется открытием: чтение — та же фикстура
    const fixture = JSON.parse(readFileSync(FIXTURE, "utf8")) as { model: { walls: Record<string, unknown> } };
    assert.equal((res.walls as unknown[]).length, Object.keys(fixture.model.walls).length);
  } finally {
    restoreTransport();
  }
});
