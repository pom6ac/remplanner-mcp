// 505 «Проверки и границы» (гард предсохранительной сверки, adapter.save):
// сравниваются И object_id, И plan_id; ошибка чтения идентификаторов перед
// save → отказ сохранения (fail-closed). Раньше сверялся только непустой
// object_id: смена одного plan_id или нечитаемые id сохранение не останавливали.
import "./helpers/tmp-home.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { buildHandle } from "../../src/editor/adapter.ts";

const COMPAT = {
  global_version: "1", planner_version: "3", bundles: [],
  object_id: "123", plan_id: "1",
  present: { WALLS: true, ROOMS2: true, restore: true, draw: true, copy: true, save: true, canvas: true, wall_link1: true, wall_link2: true, wall_calc: true },
};

function pageWith(current: { object_id?: string | null; plan_id?: string | null } | { fail: true }) {
  const listeners: Array<(r: unknown) => void> = [];
  return {
    on(_ev: string, l: (r: unknown) => void) { listeners.push(l); },
    off() {},
    async evaluate(fn: string | ((a: unknown) => unknown)): Promise<unknown> {
      if (typeof fn === "function") return {};
      const src = String(fn);
      if (src.includes("planner_ui_message_fog")) return true;
      if (src.includes("project.save")) return { started: true };
      if (src.includes("dataset.objectId")) {
        if ("fail" in current && current.fail) throw new Error("page.evaluate failed");
        return current;
      }
      return {};
    },
  };
}

const open = { status: () => 200, url: () => "https://remplanner.ru/setup/api/planner/save/?is_forced=1", text: async () => JSON.stringify({ result: "success", save_id: "s2" }) };

test("505 гард: сменился ТОЛЬКО plan_id на странице — сохранение отменено (раньше проходило)", async () => {
  const page = pageWith({ object_id: "123", plan_id: "42" });
  const handle = buildHandle(page as never, { close: async () => {} }, "123", "1", COMPAT as never, { acquire: async () => {} });
  await assert.rejects(handle.save(2000), (e: unknown) => {
    assert.equal((e as { code?: string }).code, "EDITOR_PROJECT_MISMATCH");
    return true;
  });
});

test("505: нечитаемые идентификаторы страницы перед save — отказ (fail-closed)", async () => {
  const page = pageWith({ fail: true });
  const handle = buildHandle(page as never, { close: async () => {} }, "123", "1", COMPAT as never, { acquire: async () => {} });
  await assert.rejects(handle.save(2000), (e: unknown) => (e as { code?: string }).code === "EDITOR_PROJECT_MISMATCH");
});

test("505: пустые object_id/plan_id на странице — отказ (fail-closed)", async () => {
  const page = pageWith({ object_id: null, plan_id: null });
  const handle = buildHandle(page as never, { close: async () => {} }, "123", "1", COMPAT as never, { acquire: async () => {} });
  await assert.rejects(handle.save(2000), (e: unknown) => (e as { code?: string }).code === "EDITOR_PROJECT_MISMATCH");
});

test("505: совпадающая пара object_id+plan_id — сохранение проходит", async () => {
  let saved = false;
  const page = pageWith({ object_id: "123", plan_id: "1" });
  page.on = (_ev: string, l: (r: unknown) => void) => { void l; setTimeout(() => { saved = true; l(open); }, 50); };
  const handle = buildHandle(page as never, { close: async () => {} }, "123", "1", COMPAT as never, { acquire: async () => {} });
  const res = await handle.save(3000);
  assert.equal(res.ok, true);
  assert.equal(saved, true, "project.save не запускался");
});
