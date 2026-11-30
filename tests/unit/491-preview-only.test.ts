// Этап 491, гард 493 №1 (решение координатора по ревью 492): сетевая граница
// одноразовой страницы-предпросмотра — ЗАПРЕТ ПО УМОЛЧАНИЮ. Один обработчик
// на ВСЕ запросы контекста, внутри него — точный allowlist (GET/HEAD к origin
// редактора: страница, статика бандла, картинки каталога, GET модели) и
// обработчик загрузки модели (route.fetch с maxRedirects:0 — перенаправления
// запрещены). Всё остальное — любой не-GET, другой origin, неизвестный путь —
// abort со счётчиком blocked. Офлайн-тесты без сети.
import "./helpers/tmp-home.ts";
import test from "node:test";
import assert from "node:assert/strict";
import {
  PLANNER_MODEL_URL_RE,
  PREVIEW_ALLOWED_PATHS,
  handlePlannerModelRoute,
  installPreviewGuard,
  isPreviewRequestAllowed,
  openEditorInContext,
  type PreviewWriteGuard,
} from "../../src/editor/adapter.ts";
import { McpError } from "../../src/errors.ts";

const ORIGIN = "https://remplanner.ru";
const MODEL_URL = `${ORIGIN}/setup/api/planner/?object_id=1&plan_id=1`;
const SAFE_PAYLOAD = JSON.stringify({ object_id: "1", plan_id: "1", save_id: "11", units: "cm", data: JSON.stringify({ walls: {} }) });

const codeOf = (e: unknown): string => (e instanceof McpError ? e.code : `не McpError: ${String(e)}`);

// ---------- allowlist (запрет по умолчанию) ----------

test("493: isPreviewRequestAllowed — не-GET/HEAD запрещён всегда", () => {
  assert.equal(isPreviewRequestAllowed("POST", MODEL_URL), false, "POST на маршрут модели — запрет");
  assert.equal(isPreviewRequestAllowed("PUT", `${ORIGIN}/api/x`), false);
  assert.equal(isPreviewRequestAllowed("DELETE", `${ORIGIN}/x`), false);
  assert.equal(isPreviewRequestAllowed("PATCH", `${ORIGIN}/x`), false);
  // сохранение проекта — POST к точному пути, и так запрещён методом
  assert.equal(isPreviewRequestAllowed("GET", `${ORIGIN}/setup/api/planner/save/?object_id=1`), false, "путь сохранения — не в allowlist");
});

test("493: isPreviewRequestAllowed — чужой origin и неизвестные пути запрещены", () => {
  assert.equal(isPreviewRequestAllowed("GET", "https://evil.example/planner/"), false);
  assert.equal(isPreviewRequestAllowed("GET", "http://remplanner.ru/planner/"), false, "другой origin (http) — запрет");
  assert.equal(isPreviewRequestAllowed("GET", `${ORIGIN}/setup/api/planner/new/`), false, "неизвестный путь /setup/api/planner/new/ — запрет");
  assert.equal(isPreviewRequestAllowed("GET", `${ORIGIN}/favicon.ico`), false);
  assert.equal(isPreviewRequestAllowed("GET", `${ORIGIN}/random/path`), false);
  assert.equal(isPreviewRequestAllowed("GET", "не-url"), false);
});

test("493: isPreviewRequestAllowed — точный allowlist: страница, статика, картинки, модель", () => {
  assert.equal(isPreviewRequestAllowed("GET", `${ORIGIN}/planner/`), true, "страница редактора");
  assert.equal(isPreviewRequestAllowed("HEAD", `${ORIGIN}/planner/`), true, "HEAD к странице разрешён");
  assert.equal(isPreviewRequestAllowed("GET", MODEL_URL), true, "GET модели");
  assert.equal(isPreviewRequestAllowed("GET", `${ORIGIN}/files/js/v2/app/worker_1_009.js`), true, "статика бандла");
  assert.equal(isPreviewRequestAllowed("GET", `${ORIGIN}/files/css/app.css`), true);
  assert.equal(isPreviewRequestAllowed("GET", `${ORIGIN}/images/planner/library/sofa.png`), true, "картинки каталога");
  assert.equal(isPreviewRequestAllowed("GET", `${ORIGIN}/storage/images/pic1.png`), true, "картинки пользователя");
  // allowlist — точный перечень путей (по бандлу 429 и загрузке редактора)
  assert.deepEqual(
    PREVIEW_ALLOWED_PATHS.map((r) => r.path),
    ["/planner/", "/setup/api/planner/", "/files/", "/images/planner/library/", "/storage/images/"],
  );
});

// ---------- мок контекста/маршрутов ----------

type RouteCalls = { abort: number; cont: number; fulfill: number; fetchMaxRedirects: (number | undefined)[] };

type Harness = {
  calls: RouteCalls & { routeRegistered: number };
  guard: PreviewWriteGuard;
  /** Один вызов единственного обработчика с подготовленным маршрутом. */
  call(method: string, url: string, opts?: { fetchStatus?: number; fetchBody?: string; fetchFails?: boolean }): Promise<RouteCalls>;
  unsafe: { current: unknown };
  modelDoneCount: { n: number };
};

function harness(payload: string = SAFE_PAYLOAD): Harness {
  const calls = { routeRegistered: 0, abort: 0, cont: 0, fulfill: 0, fetchMaxRedirects: [] as (number | undefined)[] };
  let registeredPattern: unknown = null;
  let handler: ((r: never) => Promise<void>) | null = null;
  const guard: PreviewWriteGuard = { blocked: 0 };
  const unsafe = { current: null as unknown };
  const modelDoneCount = { n: 0 };
  const context = {
    async route(pattern: unknown, h: (r: never) => Promise<void>): Promise<void> {
      calls.routeRegistered++;
      registeredPattern = pattern;
      handler = h;
    },
  };
  void registeredPattern;
  const call = async (method: string, url: string, opts: { fetchStatus?: number; fetchBody?: string; fetchFails?: boolean } = {}): Promise<RouteCalls> => {
    assert.ok(handler, "обработчик не зарегистрирован");
    let fellThrough = false;
    const route = {
      request: () => ({ method: () => method, url: () => url }),
      fetch: async (fo?: { maxRedirects?: number }) => {
        // 493 №1: модель запрашивается с maxRedirects:0 — перенаправления не следуются
        calls.fetchMaxRedirects.push(fo?.maxRedirects);
        if (opts.fetchFails) throw new Error("network down");
        return { status: () => opts.fetchStatus ?? 200, text: async () => opts.fetchBody ?? payload };
      },
      fulfill: async () => { calls.fulfill++; fellThrough = true; },
      abort: async () => { calls.abort++; fellThrough = true; },
      continue: async () => { calls.cont++; fellThrough = true; },
      // маршрут не должен «проваливаться» мимо гарда (fallback удалён — 493 №1)
      fallback: async () => { throw new Error("fallback не используется: один обработчик решает всё"); },
    };
    await handler!(route as never);
    if (!fellThrough) throw new Error("обработчик не завершил маршрут ни abort/continue/fulfill");
    return calls;
  };
  void installPreviewGuard(context as never, guard, {
    setUnsafe: (e: unknown) => { unsafe.current = e; },
    modelDone: () => { modelDoneCount.n++; },
  }).then(() => {
    assert.equal(registeredPattern, "**/*", "гард регистрируется ровно на все запросы контекста");
  });
  return { calls: calls as Harness["calls"], guard, call, unsafe, modelDoneCount };
}

// ---------- единый обработчик-гард ----------

test("493: installPreviewGuard — один обработчик на контексте (модель внутри, отдельной регистрации нет)", async () => {
  const h = harness();
  assert.equal(h.calls.routeRegistered, 1, "ровно одна регистрация маршрута на контексте");
  // POST на маршрут модели — заблокирован (раньше minовал гард через route.continue)
  await h.call("POST", MODEL_URL);
  assert.equal(h.calls.abort, 1);
  assert.equal(h.guard.blocked, 1);
  // POST-сохранение проекта и чужой origin — заблокированы
  await h.call("POST", `${ORIGIN}/setup/api/planner/save/?is_forced=1`);
  await h.call("GET", "https://evil.example/files/js/bundle.js");
  assert.equal(h.calls.abort, 3);
  assert.equal(h.guard.blocked, 3);
});

test("493: неизвестный GET-путь — заблокирован", async () => {
  const h = harness();
  await h.call("GET", `${ORIGIN}/setup/api/planner/new/`);
  assert.equal(h.calls.abort, 1);
  assert.equal(h.guard.blocked, 1);
  await h.call("GET", `${ORIGIN}/favicon.ico`);
  assert.equal(h.calls.abort, 2);
  assert.equal(h.guard.blocked, 2);
});

test("493: GET модели с перенаправлением — заблокирован (maxRedirects:0, fail-closed)", async () => {
  const h = harness();
  await h.call("GET", MODEL_URL, { fetchStatus: 302, fetchBody: "" });
  assert.equal(h.calls.abort, 1, "перенаправление — abort, адресат не проверяется");
  assert.equal(h.guard.blocked, 1, "перенаправление учтено счётчиком blocked");
  assert.ok(h.unsafe.current instanceof McpError, "липкая ошибка проверки установлена");
  assert.match((h.unsafe.current as McpError).message, /перенаправление/);
  assert.deepEqual(h.calls.fetchMaxRedirects, [0], "route.fetch модели — строго с maxRedirects:0");
});

test("493: обычная загрузка редактора в моке — проходит: страница и статика continue, модель fulfill, счётчик не растёт", async () => {
  const h = harness();
  assert.equal(h.calls.routeRegistered, 1);
  // страница и статика бандла — обычная отправка
  await h.call("GET", `${ORIGIN}/planner/?object_id=1`);
  await h.call("GET", `${ORIGIN}/files/js/v2/app/worker_1_009.js`);
  await h.call("GET", `${ORIGIN}/images/planner/library/sofa.png`);
  assert.equal(h.calls.cont, 3);
  assert.equal(h.calls.abort, 0);
  // GET модели — проверенный ответ отдаётся странице (fulfill)
  await h.call("GET", MODEL_URL);
  assert.equal(h.calls.fulfill, 1);
  assert.equal(h.calls.abort, 0);
  assert.equal(h.unsafe.current, null, "безопасная модель — без липкой ошибки");
  assert.equal(h.modelDoneCount.n, 1, "сигнал ожидания открытия получен");
  assert.deepEqual(h.calls.fetchMaxRedirects, [0]);
  // ни один запрос загрузки редактора не заблокирован
  assert.equal(h.guard.blocked, 0);
});

test("493: опасная модель — по-прежнему fail-closed abort (внутри единого обработчика)", async () => {
  const h = harness("<html>login</html>");
  await h.call("GET", MODEL_URL);
  assert.equal(h.calls.abort, 1);
  assert.equal(h.calls.fulfill, 0);
  assert.ok(h.unsafe.current instanceof McpError);
  assert.equal(codeOf(h.unsafe.current), "INVALID_ARGUMENT");
});

test("493: handlePlannerModelRoute — перенаправление фиксируется в счётчике через denied", async () => {
  let denied = 0;
  let unsafe: unknown = null;
  let done = 0;
  const route = {
    fetch: async () => ({ status: () => 301, text: async () => "" }),
    fulfill: async () => { throw new Error("не должен вызываться"); },
    abort: async () => {},
  };
  await handlePlannerModelRoute(route as never, {
    setUnsafe: (e) => { unsafe = e; },
    modelDone: () => { done++; },
    denied: () => { denied++; },
  });
  assert.equal(denied, 1);
  assert.equal(done, 1, "modelDone вызывается и при отказе");
  assert.ok(unsafe instanceof McpError);
  assert.equal(codeOf(unsafe), "INVALID_ARGUMENT");
});

// ---------- полный путь openEditorInContext: гард вместо отдельной регистрации ----------

test("493: openEditorInContext с гардом — ОДНА регистрация, модель проверяется внутри неё", async () => {
  const calls = { routeRegistered: 0, abort: 0, fulfill: 0, cont: 0, close: 0 };
  let handler: ((r: never) => Promise<void>) | null = null;
  const page = {
    async goto() {
      // страница грузит модель — единый обработчик пропускает проверенный ответ
      const route = {
        request: () => ({ method: () => "GET", url: () => MODEL_URL }),
        fetch: async () => ({ status: () => 200, text: async () => SAFE_PAYLOAD }),
        fulfill: async () => { calls.fulfill++; },
        abort: async () => { calls.abort++; },
        continue: async () => { calls.cont++; },
        fallback: async () => { throw new Error("fallback не используется"); },
      };
      await handler!(route as never);
      return {};
    },
    async waitForFunction() { return true; },
    async waitForTimeout() {},
    async evaluate(fn: string | ((a: unknown) => unknown), _a?: unknown): Promise<unknown> {
      if (typeof fn === "function") return {};
      const src = String(fn);
      if (src.includes("planner_ui_message_fog")) return true;
      if (src.includes("global_version")) {
        return {
          global_version: "757", planner_version: "3", bundles: [],
          object_id: "1", plan_id: "1",
          present: { WALLS: true, ROOMS2: true, restore: true, draw: true, copy: true, save: true, canvas: true, wall_link1: true, wall_link2: true, wall_calc: true },
        };
      }
      if (src.includes("$Project.restore")) {
        return { copy: {}, rooms: [], before: { walls: 0, holes: 0, items: 0 }, after: { walls: 0, holes: 0, items: 0 } };
      }
      return { object_id: "1", plan_id: "1" };
    },
    on() {}, off() {},
  };
  const context = {
    async route(_pattern: unknown, h: (r: never) => Promise<void>): Promise<void> {
      calls.routeRegistered++;
      handler = h;
    },
    newPage: async () => page,
    close: async () => { calls.close++; },
  };
  const guard: PreviewWriteGuard = { blocked: 0 };
  const handle = (await openEditorInContext({ cookies: [] } as never, "1", "1", context as never, 2000, {}, guard)) as import("../../src/editor/adapter.ts").EditorHandle & { blockedWrites?: () => number };
  assert.equal(calls.routeRegistered, 1, "ровно одна регистрация: отдельного маршрута модели нет");
  assert.equal(calls.fulfill, 1, "модель проверена и отдана страницей внутри единого обработчика");
  assert.equal(guard.blocked, 0);
  await handle.close();
  assert.equal(calls.close, 1);
  // запрещённый запрос тем же обработчиком — abort со счётчиком
  const route = {
    request: () => ({ method: () => "POST", url: () => `${ORIGIN}/setup/api/planner/save/?is_forced=1` }),
    fetch: async () => { throw new Error("не должен вызываться"); },
    fulfill: async () => { throw new Error("не должен вызываться"); },
    abort: async () => { calls.abort++; },
    continue: async () => { throw new Error("не должен вызываться"); },
    fallback: async () => { throw new Error("fallback не используется"); },
  };
  await handler!(route as never);
  assert.equal(calls.abort, 1);
  assert.equal(guard.blocked, 1, "счётчик гарда учитывает запрещённый запрос");
});

test("493: шаблон модели — save не совпадает, страница не совпадает", () => {
  assert.ok(PLANNER_MODEL_URL_RE.test(MODEL_URL));
  assert.equal(PLANNER_MODEL_URL_RE.test(`${ORIGIN}/setup/api/planner/save/?object_id=1`), false);
  assert.equal(PLANNER_MODEL_URL_RE.test(`${ORIGIN}/planner/`), false);
});
