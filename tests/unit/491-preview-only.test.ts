// Этап 491: мастера — ТОЛЬКО ПРЕДПРОСМОТР в одноразовой странице. Гард записи:
// любые запросы-записи из одноразовой страницы (не-GET и сохранение проекта)
// блокируются route-перехватом (abort) со счётчиком; загрузка модели редактором
// (GET /setup/api/planner/?…) и статика — проходят. Офлайн-тесты без сети.
import "./helpers/tmp-home.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { isWriteRequest, installPreviewWriteGuard, type PreviewWriteGuard } from "../../src/editor/adapter.ts";

test("491: isWriteRequest — не-GET запрещён, сохранение проекта запрещено даже GET", () => {
  // автосейв/сохранение бандла — POST
  assert.equal(isWriteRequest("POST", "https://remplanner.ru/setup/api/planner/save/?object_id=1&is_forced=1"), true);
  assert.equal(isWriteRequest("PUT", "https://remplanner.ru/api/anything"), true);
  assert.equal(isWriteRequest("DELETE", "https://remplanner.ru/api/x"), true);
  assert.equal(isWriteRequest("PATCH", "https://remplanner.ru/x"), true);
  // сохранение GET-формой тоже не пропускаем (fail-closed)
  assert.equal(isWriteRequest("GET", "https://remplanner.ru/setup/api/planner/save/?object_id=1"), true);
  // загрузка модели редактором и статика — проходят
  assert.equal(isWriteRequest("GET", "https://remplanner.ru/setup/api/planner/?object_id=1&plan_id=1"), false);
  assert.equal(isWriteRequest("GET", "https://remplanner.ru/planner/"), false);
  assert.equal(isWriteRequest("GET", "https://remplanner.ru/files/js/bundle.js"), false);
});

test("491: installPreviewWriteGuard — запросы-записи abort со счётчиком, остальное — fallback", async () => {
  let registeredHandler: ((r: unknown) => Promise<void>) | null = null;
  const context = {
    // мок контекста: запоминает обработчик (как context.route на playwright)
    async route(_pattern: string, handler: (r: unknown) => Promise<void>): Promise<void> {
      registeredHandler = handler;
    },
  };
  const guard: PreviewWriteGuard = { blocked: 0 };
  await installPreviewWriteGuard(context as never, guard);
  assert.ok(registeredHandler, "обработчик зарегистрирован на контексте");
  const call = async (method: string, url: string): Promise<{ blocked: boolean }> => {
    let fellThrough = false;
    await registeredHandler!({
      request: () => ({ method: () => method, url: () => url }),
      abort: async () => undefined,
      fallback: async () => { fellThrough = true; },
    });
    return { blocked: !fellThrough };
  };
  // POST-сохранение — abort, счётчик растёт
  assert.deepEqual(await call("POST", "https://remplanner.ru/setup/api/planner/save/?is_forced=1"), { blocked: true });
  assert.equal(guard.blocked, 1);
  assert.deepEqual(await call("POST", "https://remplanner.ru/api/other"), { blocked: true });
  assert.equal(guard.blocked, 2);
  // GET модели редактора и статика — мимо гарда (fallback → обычная отправка)
  assert.deepEqual(await call("GET", "https://remplanner.ru/setup/api/planner/?object_id=1&plan_id=1"), { blocked: false });
  assert.deepEqual(await call("GET", "https://remplanner.ru/files/js/bundle.js"), { blocked: false });
  assert.equal(guard.blocked, 2);
});
