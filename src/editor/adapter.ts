import { createHash } from "node:crypto";
import type { BrowserContext, Page, Route } from "playwright-core";
import { getSharedBrowser } from "../browser.ts";
import { BASE_URL, BROWSER_TIMEOUT_MS } from "../config.ts";
import { McpError } from "../errors.ts";
import { parseSaveResponse, isReloadResponse, parseLoadResponse, type RawLoadResponse } from "../api.ts";
import { saveLimiter } from "../http.ts";
import { PAGE } from "./inject.js";
import { wallAxisSegments, wallAxisSetsEqual, wallAxisCoverageCm } from "../model/walls.ts";
import { assertModelSafeForEditor } from "../model/strings.ts";
import type { Model } from "../model/types.ts";
import type { PrsLayoutRaw } from "../model/projections.ts";
import { ROOM_ID_PATTERN, MAX_RENDER_MISSING_LISTED } from "../limits.ts";
import { readCompat, assertCompatible, trackVersion, type CompatInfo, type CompatPresent } from "./compat.ts";
import type { SessionState } from "../session.ts";

export { type CompatInfo, type CompatPresent } from "./compat.ts";

export type EditorRoom = {
  id: string;
  name: string | null;
  /** Площадь по внутренним граням, м² (поле ROOMS2.area — в м²·100? нет: см²/10000 уже даёт м²; берём как есть). */
  area: number | null;
  area_m2: number | null;
  height: number | null;
  /** Полигон комнаты в см (живой ROOMS2/ROOMS1). */
  polygon?: { x: number; y: number }[];
};

/** Стена после draw (design §12.4): связи концов и признак наложения. */
export type NormalizedWall = {
  id: string;
  p1: { x: number; y: number };
  p2: { x: number; y: number };
  depth: number;
  link1: { ct: string; id: string; z0?: string; z1?: string; pos?: string } | null;
  link2: { ct: string; id: string; z0?: string; z1?: string; pos?: string } | null;
  overWall: boolean | null;
};

export type NormalizeResult = {
  /** project.copy("server") после restore → draw({rooms:1}). */
  model: Record<string, unknown>;
  rooms: EditorRoom[];
  before: { walls: number; holes: number; items: number; pillars?: number; rigels?: number };
  after: { walls: number; holes: number; items: number; pillars?: number; rigels?: number };
  /** Стены живого редактора после draw: связи концов и isOverWall (§12.4). */
  walls?: NormalizedWall[];
  /** Счётчики ошибок редактора из copy("server"). */
  errors?: Record<string, number> | null;
  /**
   * Статус повторного пересчёта комнат сохранения (ревью 139 m2):
   * "ok" — пересчёт прошёл, иначе — краткий код ошибки редактора
   * (без пользовательских данных). Пусто у старых моков/страниц.
   */
  roomsRebuild?: string;
};

export type EditorSaveResult = {
  ok: boolean;
  saveId: string | null;
  conflict: boolean;
};

export type RenderOptions = {
  /** Лист плана: init, create_walls, rooms, furniture, santeh, … */
  sheet?: string;
  widthPx?: number;
  dimensions?: boolean;
  /**
   * id предметов, которые должны быть ВИДНЫ на листе options.sheet (ревью v0.1.1 №3).
   * Вычисляет вызывающий: предметы не с этого листа (например, мебель на init) в
   * список не включаются — их слой на листе заведомо скрыт. draw и загрузка иконок
   * асинхронны — без ожидания скриншот фиксирует холст без предметов (дефект 1,
   * живая проба 17). Проверяются реальные DOM-элементы с видимостью, не подстрока
   * в innerHTML; при таймауте — RENDER_OUT_OF_SYNC без PNG.
   */
  itemIds?: string[];
};

export type EditorHandle = {
  objectId: string;
  planId: string;
  compat: CompatInfo;
  page: Page;
  normalize(model: Record<string, unknown>, waitMs?: number, opts?: { suppressCookiePlan?: boolean }): Promise<NormalizeResult>;
  /** Раскладка развёрток комнаты (этап 406); у старых моков может отсутствовать. */
  save(timeoutMs?: number): Promise<EditorSaveResult>;
  renderPng(options?: RenderOptions): Promise<Buffer>;
  /** Раскладка развёрток комнаты настоящим кодом редактора (этап 406). */
  prsLayout(model: Record<string, unknown>, roomId: string): Promise<PrsLayoutRaw>;
  /** Мастер «Построить узлы/трубы водоснабжения» (этап 486); у старых моков отсутствует. */
  waterAutoBuild?(opts: { nodes: boolean; pipes: boolean }): Promise<WaterAutoBuildRaw>;
  /** Мастер «Построить автоматически» электрощитка (этап 486); у старых моков отсутствует. */
  shieldAutoBuild?(opts: ShieldAutoBuildOpts): Promise<ShieldAutoBuildRaw>;
  compatInfo(): Promise<CompatInfo>;
  close(): Promise<void>;
};

/** Аргументы мастера щитка для страницы (этап 488): уникальная пара (ключ записи
 *  + id предмета), модель для отката страницы при побочном эффекте, DOM-настройки
 *  диалога — явные. */
export type ShieldAutoBuildOpts = {
  shield_key: string;
  shield_item_id: string;
  model: Record<string, unknown>;
  voltage: boolean;
  socket: boolean;
  counter: boolean;
  phase: string;
  type_build: "uzo" | "diff";
};

/** Сырой ответ страницы мастера воды (этап 488): только id и ключи l10n;
 *  poll_timeout — счётчики копии не сошлись за отведённое время (хост отказывает). */
export type WaterAutoBuildRaw = {
  built: boolean;
  error: string | null;
  warnings: string[];
  created_items: string[];
  removed_items: string[];
  created_pipes: string[];
  poll_timeout?: boolean;
  copy: Record<string, unknown>;
};

/** Сырой ответ страницы мастера щитка (этап 488). */
export type ShieldAutoBuildRaw = {
  found: boolean;
  built: boolean;
  error: string | null;
  shield_key: string | null;
  settings: Record<string, unknown> | null;
  poll_timeout?: boolean;
  copy: Record<string, unknown>;
};

/** Опции открытия редактора. */
export type OpenEditorOptions = {
  /**
   * Анонимный проект: контекст редактора не должен содержать cookies аккаунта
   * (инцидент 2026-11-15). object_id/plan_id редактора для свежего анонимного
   * проекта могут отличаться от запрошенных — они принимаются как фактические.
   */
  anonymous?: boolean;
};

/**
 * URL загрузки модели СТРАНИЦЕЙ редактора: GET /setup/api/planner/?… (сохранение —
 * /planner/save/, в шаблон не попадает). Экспортирован для офлайн-тестов гарда.
 */
export const PLANNER_MODEL_URL_RE = /\/setup\/api\/planner\/\?/;

/**
 * Проверка СЫРОГО ответа сервера с моделью проекта — того, что страница редактора
 * сама получает по GET /setup/api/planner/ и исполняет ($Project.restore →
 * CustomPlans.restore → addIconToPage, innerHTML). Fail-closed (ревью 380 №21):
 * опасные строки в модели, непроверяемый или нестандартный ответ запрещают
 * передачу модели в Chromium. Экспортирована для офлайн-тестов.
 */
export function assertPlannerModelResponse(rawBody: string): void {
  let raw: unknown;
  try {
    raw = JSON.parse(rawBody);
  } catch {
    throw new McpError(
      "INVALID_ARGUMENT",
      "ответ сервера с моделью проекта не разобран как JSON — передача модели в Chromium отменена (fail-closed, ревью 380 №21)",
    );
  }
  if (typeof raw !== "object" || raw === null || typeof (raw as { data?: unknown }).data !== "string") {
    throw new McpError(
      "INVALID_ARGUMENT",
      "в ответе сервера нет строки data с моделью проекта — передача модели в Chromium отменена (fail-closed, ревью 380 №21)",
    );
  }
  const loaded = parseLoadResponse(raw as RawLoadResponse);
  assertModelSafeForEditor(loaded.model as unknown as Model);
}

/**
 * Защита от записи в чужой проект (инцидент 2026-11-15): анонимный поток не может
 * идти с cookies аккаунта, аккаунтный проект — открываться под другим object_id.
 */
export function assertProjectSession(
  session: SessionState,
  opts: OpenEditorOptions | undefined,
): void {
  if (opts?.anonymous && session.account) {
    throw new McpError("EDITOR_PROJECT_MISMATCH", "анонимный проект нельзя открывать с cookies аккаунта (state.json) — редактор открыл бы текущий проект аккаунта", {
      hint: "анонимные потоки используют отдельную сессию без аккаунтных cookies",
    });
  }
}

function cookieArgs(session: SessionState): { name: string; value: string; domain: string; path: string }[] {
  return session.cookies
    .filter((c) => c.domain.endsWith("remplanner.ru"))
    .map((c) => ({ name: c.name, value: c.value, domain: c.domain, path: c.path || "/" }));
}

/**
 * Опции Browser.newContext (ревью 385 №38: вынесено для офлайн-теста).
 * serviceWorkers: "block" — page.route на контексте не видит запросы service
 * worker, поэтому они блокируются целиком (в бандле navigator.serviceWorker
 * нет, но защита не должна зависеть от бандла).
 */
export function newContextOptions() {
  return {
    viewport: { width: 1600, height: 1000 },
    locale: "ru-RU",
    serviceWorkers: "block" as const,
  };
}

/**
 * Одноразовая страница-предпросмотр (этап 491; гард — 493 №1, решение координатора
 * по ревью 492): мастера автопостроения исполняются в ОТДЕЛЬНОЙ странице (новый
 * контекст того же браузера, та же сессия), которая закрывается в finally; общая
 * страница редактора MCP не используется и не меняется. Сетевая граница — ЗАПРЕТ
 * ПО УМОЛЧАНИЮ: ОДИН обработчик на ВСЕ запросы контекста (маска звёздочка-слэш-
 * звёздочка), внутри которого и allowlist, и загрузка модели (отдельной
 * регистрацией маршрута модели обойти его нельзя, порядок регистрации не важен).
 * Разрешены только GET/HEAD к origin
 * редактора по точному allowlist путей; всё остальное (любой не-GET, другой
 * origin, неизвестный путь) — abort со счётчиком blocked. Загрузка модели —
 * route.fetch с maxRedirects:0: любое перенаправление — fail-closed abort.
 */

/** Origin редактора (493 №1: чужой origin — запрет по умолчанию). */
const EDITOR_ORIGIN = new URL(BASE_URL).origin;

/**
 * Точный allowlist путей одноразовой страницы — по бандлу редактора (429-app.js)
 * и реальной загрузке /planner/: сама страница, статика бандла (/files/ — js/css/
 * workers), картинки каталога (/images/planner/library/) и картинки пользователя
 * (/storage/images/, load_picture), GET модели. Шрифты рендера/PDF — base64 в
 * бандле, сети не требуют. Экспортирован для офлайн-тестов гарда.
 */
export const PREVIEW_ALLOWED_PATHS: readonly { path: string; exact?: boolean }[] = [
  { path: "/planner/", exact: true }, // страница редактора
  { path: "/setup/api/planner/", exact: true }, // GET модели (метод проверяется в обработчике модели)
  { path: "/files/" }, // статика бандла: js/css/workers
  { path: "/images/planner/library/" }, // картинки каталога
  { path: "/storage/images/" }, // картинки пользователя (load_picture)
];

/**
 * Разрешён ли запрос одноразовой страницы: только GET/HEAD к origin редактора
 * по точному allowlist путей (493 №1). Экспортирована для офлайн-тестов гарда.
 */
export function isPreviewRequestAllowed(method: string, url: string): boolean {
  const m = method.toUpperCase();
  if (m !== "GET" && m !== "HEAD") return false;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.origin !== EDITOR_ORIGIN) return false;
  const p = u.pathname;
  for (const rule of PREVIEW_ALLOWED_PATHS) {
    if (rule.exact ? p === rule.path : p.startsWith(rule.path)) return true;
  }
  return false;
}

export type PreviewWriteGuard = {
  /** Сколько запрещённых запросов одноразовой страницы заблокировано (abort). */
  blocked: number;
};

/**
 * Обработка GET модели внутри единого обработчика-гарда (та же логика проверки
 * ответа, что у отдельной регистрации маршрута модели общей страницы): ответ
 * проверяется до отдачи странице, fail-closed при любой ошибке; перенаправления
 * запрещены (route.fetch с maxRedirects:0, любой 3xx — abort). deps.setUnsafe —
 * «липкая» ошибка проверки, deps.modelDone — сигнал ожидания открытия,
 * deps.denied — учёт запрещённого запроса (перенаправление) в счётчике гарда.
 * @internal экспортирована для офлайн-тестов гарда.
 */
export async function handlePlannerModelRoute(
  route: Pick<Route, "fetch" | "fulfill" | "abort">,
  deps: { setUnsafe(e: unknown): void; modelDone(): void; denied?(): void },
): Promise<void> {
  try {
    // 493 №1: перенаправление не проверяемо — maxRedirects:0, любой 3xx — fail-closed
    const response = await route.fetch({ maxRedirects: 0 });
    if (response.status() >= 300 && response.status() < 400) {
      deps.denied?.();
      throw new McpError(
        "INVALID_ARGUMENT",
        `загрузка модели — перенаправление (${response.status()}): адресат не проверяется — страница модель не получает (fail-closed, 493 №1)`,
      );
    }
    const rawBody = await response.text();
    // ревью 383 №32б: reload:101 (истекшая сессия) — SESSION_EXPIRED до
    // разбора модели, а не INVALID_ARGUMENT «нет строки data»
    let parsed: unknown;
    try { parsed = JSON.parse(rawBody); } catch { parsed = null; }
    if (isReloadResponse(parsed)) {
      throw new McpError("SESSION_EXPIRED", "сессия истекла (reload:101) при загрузке модели редактором", {
        hint: "выполните npm run login",
      });
    }
    assertPlannerModelResponse(rawBody);
    await route.fulfill({ response });
  } catch (e) {
    // fail-closed: любая ошибка проверки (опасные строки, нестандартный
    // ответ, сбой сети, перенаправление) — abort и отказ, страница модель
    // не получает; текст ошибки без тела ответа сервера
    deps.setUnsafe(
      e instanceof McpError
        ? e
        : new McpError(
            "INVALID_ARGUMENT",
            `не удалось проверить ответ сервера с моделью проекта (${e instanceof Error ? e.message : String(e)}) — передача модели в Chromium отменена (fail-closed, ревью 380 №21)`,
          ),
    );
    await route.abort().catch(() => {});
  } finally {
    deps.modelDone();
  }
}

/**
 * ЕДИНЫЙ обработчик-гард одноразовой страницы (493 №1, запрет по умолчанию):
 * одна регистрация обработчика на ВСЕ запросы контекста, внутри неё — allowlist и
 * обработчик загрузки модели. Вызывается ДО openEditorInContext (до всякой
 * навигации). Экспортирована для офлайн-тестов гарда.
 */
export async function installPreviewGuard(
  context: Pick<BrowserContext, "route">,
  guard: PreviewWriteGuard,
  modelDeps: { setUnsafe(e: unknown): void; modelDone(): void },
): Promise<void> {
  await context.route("**/*", async (route) => {
    const req = route.request();
    if (!isPreviewRequestAllowed(req.method(), req.url())) {
      guard.blocked++;
      await route.abort().catch(() => {});
      return;
    }
    if (PLANNER_MODEL_URL_RE.test(req.url())) {
      // модель — только GET (HEAD/прочее к точке модели — запрет)
      if (req.method().toUpperCase() !== "GET") {
        guard.blocked++;
        await route.abort().catch(() => {});
        return;
      }
      await handlePlannerModelRoute(route, { ...modelDeps, denied: () => { guard.blocked++; } });
      return;
    }
    // разрешённый запрос (страница, статика, картинки) — обычная отправка
    await route.continue().catch(() => {});
  });
}

export async function openPreviewEditor(
  session: SessionState,
  objectId: string,
  planId = "1",
  timeoutMs: number = BROWSER_TIMEOUT_MS,
  opts: OpenEditorOptions = {},
): Promise<EditorHandle> {
  const context = await newEditorContext(session, opts);
  try {
    const guard: PreviewWriteGuard = { blocked: 0 };
    // единый обработчик-гард регистрируется ВНУТРИ openEditorInContext до всякой
    // навигации — отдельной регистрации маршрута модели нет, обойти нельзя
    const handle = await openEditorInContext(session, objectId, planId, context, timeoutMs, opts, guard);
    // счётчик заблокированных записей — часть хендла одноразовой страницы
    // (одноразовая страница закрытия в finally ждёт от вызывающего; close здесь
    // закрывает контекст целиком)
    const withGuard = handle as EditorHandle & { blockedWrites?: () => number };
    withGuard.blockedWrites = () => guard.blocked;
    return withGuard;
  } catch (e) {
    await context.close().catch(() => {});
    throw e;
  }
}

/**
 * Открывает редактор /planner/ для проекта (проект должен быть «текущим» по cookies:
 * object_id / object_plan_id / authkey / visitor_id из анонимной или аккаунтной сессии).
 * opts.anonymous — анонимный поток: cookies аккаунта запрещены; несовпадение id для
 * анонимного проекта допустимо (редактор создаёт свои), для аккаунтного — ошибка.
 */
export async function openEditor(
  session: SessionState,
  objectId: string,
  planId = "1",
  timeoutMs: number = BROWSER_TIMEOUT_MS,
  opts: OpenEditorOptions = {},
): Promise<EditorHandle> {
  const context = await newEditorContext(session, opts);
  try {
    return await openEditorInContext(session, objectId, planId, context, timeoutMs, opts);
  } catch (e) {
    await context.close().catch(() => {});
    throw e;
  }
}

/**
 * Единая точка создания контекста редактора (387 №43): РОВНО newContextOptions()
 * (serviceWorkers: "block"), cookies сессии. Используется openEditor (общая
 * страница) и openPreviewEditor (одноразовая страница-предпросмотр, 491).
 */
async function newEditorContext(session: SessionState, opts: OpenEditorOptions): Promise<BrowserContext> {
  assertProjectSession(session, opts);
  const browser = await getSharedBrowser();
  const context: BrowserContext = await browser.newContext(newContextOptions());
  if (session.cookies.length > 0) {
    await context.addCookies(cookieArgs(session)).catch(() => {});
  }
  return context;
}

/**
 * Открытие редактора в уже созданном контексте. try начинается СРАЗУ после выделения
 * контекста: отказ newPage/goto тоже должен закрывать контекст (R2-11).
 * @internal экспортирована для офлайн-тестов (мок контекста, без браузера).
 */
export async function openEditorInContext(
  session: SessionState,
  objectId: string,
  planId: string,
  context: Pick<BrowserContext, "newPage" | "route"> & { close(): Promise<void>; addCookies?: unknown },
  timeoutMs: number = BROWSER_TIMEOUT_MS,
  opts: OpenEditorOptions = {},
  /**
   * 493 №1: гард одноразовой страницы-предпросмотра (запрет по умолчанию) —
   * единый обработчик на все запросы контекста вместо отдельной регистрации
   * маршрута модели.
   */
  previewGuard?: PreviewWriteGuard,
): Promise<EditorHandle> {
  // до всякой навигации: анонимный поток с аккаунтной сессией запрещён (инцидент 2026-11-15)
  assertProjectSession(session, opts);
  try {
    const page = await context.newPage();
    // ревью 380 №21/№27: ДО goto перехватываем ответ GET /setup/api/planner/? —
    // страницу грузит САМА страница и исполняет серверную модель ($Project.restore →
    // addIconToPage, innerHTML). Ответ проверяется до отдачи браузеру: опасная или
    // непроверяемая модель — route.abort() и отказ INVALID_ARGUMENT (fail-closed).
    // Это единая точка для всех запусков/перезагрузок страницы и для окна гонки
    // между свежим GET в runSave и GET самой страницы (№27). Каким бы путём ни
    // пришёл вызов (render_plan, wall-мутации, каталог, undo/redo, import,
    // повторный open, save), страницу не получает ничто, кроме проверенной модели.
    // Ревью 383 №33: route на КОНТЕКСТЕ (page.route не видит service worker).
    // 493 №1: в одноразовой странице-предпросмотре (previewGuard) и allowlist, и
    // загрузка модели — ОДИН обработчик на все запросы: отдельной регистрацией
    // маршрута модели его обойти нельзя, порядок регистрации не важен.
    let unsafeModelError: unknown = null;
    let modelResponseDone: () => void = () => {};
    const modelResponseSeen = new Promise<void>((resolve) => {
      modelResponseDone = resolve;
    });
    const modelDeps = {
      setUnsafe: (e: unknown) => { unsafeModelError = e; },
      modelDone: () => modelResponseDone(),
    };
    if (previewGuard) {
      await installPreviewGuard(context, previewGuard, modelDeps);
    } else {
      await context.route(PLANNER_MODEL_URL_RE, async (route) => {
        // общая страница редактора сама сохраняет проект (POST) — ограничение
        // только на ответ модели; не-GET идёт мимо перехватчика
        if (route.request().method() !== "GET") {
          await route.continue();
          return;
        }
        await handlePlannerModelRoute(route, modelDeps);
      });
    }
    await page.goto(`${BASE_URL}/planner/`, { waitUntil: "domcontentloaded", timeout: timeoutMs });
    // Дождаться проверенного ответа модели (route.fulfill) или таймаута — как раньше
    // waitForResponse с catch: без ответа restore/draw гоняются с асинхронной
    // инициализацией редактора (copy('server') пуст).
    // Ревью 383 №32в: таймер очищается.
    let raceTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        modelResponseSeen,
        new Promise((resolve) => { raceTimer = setTimeout(resolve, timeoutMs); }),
      ]);
    } finally {
      clearTimeout(raceTimer);
    }
    // ревью 383 №32а: ошибка проверки ответа модели «липкая» — страница может
    // перезагрузиться (i.reload, restore_project) и получить второй, опасный
    // ответ уже после открытия; ошибка остаётся читаемой во всех методах handle
    const unsafeError = (): unknown => unsafeModelError;
    if (unsafeModelError !== null) throw unsafeModelError;
    await page
      .waitForFunction(PAGE.readyCheck, undefined, { timeout: timeoutMs, polling: 250 })
      .catch(async () => {
        const snippet = await page
          .evaluate(() => `${document.title} | ${location.pathname}`)
          .catch(() => "страница недоступна");
        throw new McpError("EDITOR_INCOMPATIBLE", `редактор не готов после открытия /planner/ (${snippet})`, {
          hint: "проверьте доступ к remplanner.ru и наличие Chrome (npm run check)",
        });
      });
    await page.evaluate(PAGE.clearFog);
    // осадка после инициализации: walls/rooms глобалы дорисовываются асинхронно
    await page.waitForTimeout(1500);
    const compat = await readCompat(page);
    assertCompatible(compat);
    trackVersion(compat);
    // защита от чужого проекта (инцидент 2026-11-15): редактор открыл не тот object_id/plan_id.
    // Для анонимных проектов расхождение допустимо: редактор создаёт свои id, их принимаем.
    if (!opts.anonymous) {
      const mismatch: string[] = [];
      if (compat.object_id && objectId && compat.object_id !== String(objectId)) {
        mismatch.push(`object_id ${compat.object_id} ≠ запрошенного ${objectId}`);
      }
      if (compat.plan_id && planId && compat.plan_id !== String(planId)) {
        mismatch.push(`plan_id ${compat.plan_id} ≠ запрошенного ${planId}`);
      }
      if (mismatch.length > 0) {
        throw new McpError("EDITOR_PROJECT_MISMATCH", `редактор открыл не запрошенный проект: ${mismatch.join(", ")}`, {
          hint: "cookies сессии указывают на другой проект; сохранение в чужой проект запрещено",
          details: { requested_object_id: objectId, requested_plan_id: planId, editor_object_id: compat.object_id, editor_plan_id: compat.plan_id },
        });
      }
    }
    return buildHandle(page, context, objectId, planId, compat, saveLimiter, opts, unsafeError);
  } catch (e) {
    await context.close().catch(() => {});
    throw e;
  }
}

/** @internal экспортирован для офлайн-тестов адаптера (мок Page, без браузера). */
export function buildHandle(
  page: Page,
  context: { close(): Promise<void> },
  objectId: string,
  planId: string,
  compat: CompatInfo,
  /** Квота сохранений; подменяется в офлайн-тестах, по умолчанию общая (R2-10). */
  limiter: { acquire(): Promise<void> } = saveLimiter,
  opts: OpenEditorOptions = {},
  /**
   * Липкая ошибка проверки ответа модели (ревью 383 №32а): страница может
   * перезагрузиться и получить опасный ответ уже после открытия — ошибка
   * проверяется в каждом методе handle, редактор не продолжает работу молча.
   */
  unsafeError: () => unknown = () => null,
): EditorHandle {
  // Целевой проект (инцидент 2026-11-15): фактические id страницы на момент открытия.
  // Для анонимных проектов редактор создаёт свои id — целевой тот, что сообщил редактор.
  const expectedObjectId = opts.anonymous ? (compat.object_id ?? objectId) : (compat.object_id || objectId);
  const expectedPlanId = opts.anonymous ? (compat.plan_id ?? planId) : (compat.plan_id || planId);
  // ревью 383 №32а: липкая ошибка — проверяется в каждом методе handle
  const failIfUnsafe = (): void => {
    const stuck = unsafeError();
    if (stuck !== null && stuck !== undefined) throw stuck;
  };
  const handle: EditorHandle = {
    objectId: expectedObjectId,
    planId: expectedPlanId,
    compat,
    page,
    async normalize(model, waitMs = 1200, opts?: { suppressCookiePlan?: boolean }): Promise<NormalizeResult> {
      failIfUnsafe();
      // ревью 378 №14/№15: граница передачи модели в Chromium — restore ниже
      // исполняет CustomPlans.restore → addIconToPage (innerHTML имени листа,
      // data-id/data-date) прямо в page.evaluate. Проверка перед КАЖДОЙ
      // передачей, независимо от состояния редактора и пути модели
      // (единая точка assertModelSafeForEditor).
      assertModelSafeForEditor(model as unknown as Model);
      await page.evaluate(PAGE.clearFog);
      // R2-16 + ревью v0.1.1 №4: сравниваем ВХОДНУЮ модель с результатом — молчаливое
      // удаление элементов редактором не должно проходить как успех. Стены сравниваются
      // по покрытию осей (wallAxisCoverageCm): разрез и слияние коллинеарных стен —
      // допустимая нормализация (design §12), реальная потеря стены покрытие уменьшает;
      // проёмы и предметы потеряны быть не могут.
      const input = {
        walls: Object.keys((model as { walls?: Record<string, unknown> }).walls ?? {}).length,
        holes: Object.values((model as { walls?: Record<string, { holes?: Record<string, unknown> }> }).walls ?? {})
          .reduce((n: number, w: { holes?: Record<string, unknown> }) => n + Object.keys(w.holes ?? {}).length, 0),
        items: Object.keys((model as { items?: Record<string, unknown> }).items ?? {}).length,
        pillars: Object.keys((model as { pillars?: Record<string, unknown> }).pillars ?? {}).length,
        rigels: Object.keys((model as { rigels?: Record<string, unknown> }).rigels ?? {}).length,
      };
      // Playwright не вызывает строковые функции с аргументами — аргумент через window.
      // Повтор попытки: сразу после открытия редактора copy('server') может отставать
      // от живых WALLS (внутри inject.js есть опрос, здесь — подстраховка).
      let last: { restoreError: string } | NormalizeResult | undefined;
      for (let attempt = 0; attempt < 3; attempt++) {
        if (attempt > 0) await page.waitForTimeout(1200);
        await page.evaluate((arg) => {
          (window as unknown as { __remplanner_arg?: unknown }).__remplanner_arg = arg;
        }, { model, waitMs, noChangePlan: opts?.suppressCookiePlan === true });
        const res = (await page.evaluate(PAGE.restoreDrawCopy)) as
          | { restoreError: string; copy?: Record<string, unknown> }
          | (Omit<NormalizeResult, "model"> & { copy: Record<string, unknown> });
        if ("restoreError" in res) {
          throw new McpError("NORMALIZATION_DROPPED", `редактор отверг модель при restore: ${res.restoreError}`);
        }
        const result: NormalizeResult = {
          rooms: res.rooms,
          before: res.before,
          after: res.after,
          model: res.copy,
          // старые моки/страницы без этих полей — пустые значения по умолчанию
          walls: (res as { walls?: NormalizedWall[] }).walls ?? [],
          errors: (res as { errors?: Record<string, number> | null }).errors ?? null,
          roomsRebuild: (res as { roomsRebuild?: string }).roomsRebuild ?? "ok",
        };
        last = result;
        const copyWalls = Object.keys((result.model as { walls?: Record<string, unknown> })?.walls ?? {}).length;
        if (copyWalls === 0 && result.after.walls > 0) continue; // copy отстаёт — повтор
        // сверка «вход → редактор»: явная политика допустимых изменений (R2-16, №4,
        // R2-3): стены — эквивалентность канонических наборов осевых отрезков,
        // разрез/слияние коллинеарных стен допустимы, сдвиг/лишняя стена — нет
        const dropped: string[] = [];
        const inputWalls = (model as { walls?: Record<string, { p1: { x: number; y: number }; p2: { x: number; y: number } }> }).walls;
        const afterWalls = (result.model as { walls?: Record<string, { p1: { x: number; y: number }; p2: { x: number; y: number } }> }).walls;
        if (!wallAxisSetsEqual(wallAxisSegments(afterWalls), wallAxisSegments(inputWalls))) {
          dropped.push(`walls axis segments ${wallAxisSegments(inputWalls).length}→${wallAxisSegments(afterWalls).length} (покрытие ${Math.round(wallAxisCoverageCm(inputWalls) * 10)}→${Math.round(wallAxisCoverageCm(afterWalls) * 10)} мм)`);
        }
        if (result.after.holes < input.holes) dropped.push(`openings ${input.holes}→${result.after.holes}`);
        if (result.after.items < input.items) dropped.push(`items ${input.items}→${result.after.items}`);
        if (result.after.pillars !== undefined && result.after.pillars < (input.pillars ?? 0)) dropped.push(`pillars ${input.pillars}→${result.after.pillars}`);
        if (result.after.rigels !== undefined && result.after.rigels < (input.rigels ?? 0)) dropped.push(`rigels ${input.rigels}→${result.after.rigels}`);
        if (dropped.length > 0) {
          throw new McpError("NORMALIZATION_DROPPED", `редактор молча удалил элементы: ${dropped.join(", ")}`, {
            details: { dropped },
          });
        }
        return result;
      }
      return last as NormalizeResult;
    },
    async save(timeoutMs = BROWSER_TIMEOUT_MS): Promise<EditorSaveResult> {
      failIfUnsafe();
      // квота сохранений сайта (≤ 1 в 5 с, R2-10): браузерный save не минует лимитер
      await limiter.acquire();
      await page.evaluate(PAGE.clearFog);
      // предсохранительная сверка целевого проекта (инцидент 2026-11-15;
      // ревью 505 «Проверки и границы»): сравниваются И object_id, И plan_id —
      // смена одного plan_id или ошибка чтения идентификаторов сами по себе
      // должны останавливать сохранение (fail-closed: нечитаемые id — отказ)
      const current = await page.evaluate(PAGE.currentIds).catch(() => null) as { object_id?: string | null; plan_id?: string | null } | null;
      const readObject = current && typeof current.object_id === "string" ? current.object_id : "";
      const readPlan = current && typeof current.plan_id === "string" ? current.plan_id : "";
      if (readObject === "" || readPlan === "") {
        throw new McpError("EDITOR_PROJECT_MISMATCH", `перед сохранением не читаются идентификаторы проекта страницы (object_id: ${readObject === "" ? "нет" : "ok"}, plan_id: ${readPlan === "" ? "нет" : "ok"}) — сохранение отменено (fail-closed)`, {
          details: { expected_object_id: expectedObjectId, expected_plan_id: expectedPlanId, read_object_id: readObject === "", read_plan_id: readPlan === "" },
        });
      }
      if (readObject !== expectedObjectId || readPlan !== expectedPlanId) {
        throw new McpError("EDITOR_PROJECT_MISMATCH", `страница редактора сменила проект: object_id ${readObject} / plan_id ${readPlan} ≠ целевых ${expectedObjectId}/${expectedPlanId} — сохранение отменено`, {
          details: { expected_object_id: expectedObjectId, expected_plan_id: expectedPlanId, current_object_id: readObject, current_plan_id: readPlan },
        });
      }
      // R2-8: ОДИН постоянный listener регистрируется ДО триггера сохранения и
      // остаётся до конца сбора — ни чужой рано летящий автосейв, ни наш поздний
      // ответ не пропускаются; никаких повторных подписок waitForResponse.
      type SaveResponse = { url(): string; status(): number; text(): Promise<string>; request(): { postData(): string | null } | null };
      const responses: SaveResponse[] = [];
      const handler = (r: SaveResponse): void => {
        if (!r.url().includes("/setup/api/planner/save/")) return;
        responses.push(r);
      };
      (page as unknown as { on(ev: string, fn: (r: SaveResponse) => void): void }).on("response", handler);
      try {
        const started = (await page.evaluate(PAGE.savePlan)) as { started: boolean; error?: string };
        if (!started.started) {
          throw new McpError("SITE_ERROR", `project.save не сработал: ${started.error ?? "?"}`);
        }
        // ждём первый ответ, затем — окно тишины: отложенные автосейвы редактора
        const t0 = Date.now();
        while (responses.length === 0 && Date.now() - t0 < timeoutMs) {
          await new Promise((r) => setTimeout(r, 150));
        }
        // корреляция: наш project.save(false,true) отвечает is_forced=1 в query,
        // чужие автосейвы — без него (R2-8)
        const isForced = (r: SaveResponse): boolean => /[?&]is_forced=1(?:&|$)/.test(r.url());
        let lastCount = 0;
        let quietSince = Date.now();
        const QUIET_MS = 1500;
        // ждём окно тишины И наш принудительный ответ: чужой ранний автосейв не
        // завершает ожидание — наш save может прийти позже (R2-8)
        while (Date.now() - t0 < timeoutMs) {
          const hasForced = responses.some(isForced);
          if (hasForced && Date.now() - quietSince >= QUIET_MS) break;
          await new Promise((r) => setTimeout(r, 150));
          if (responses.length !== lastCount) {
            lastCount = responses.length;
            quietSince = Date.now();
          }
        }
        if (responses.length === 0) {
          throw new McpError("TIMEOUT", "редактор не ответил на сохранение за отведённое время");
        }
        // статусы всех относящихся ответов (R2-8): 5xx/429 не превращаем в «не-JSON»
        for (const r of responses) {
          if (r.status() >= 400) {
            throw new McpError("SITE_ERROR", `сайт ответил ${r.status()} на сохранение`);
          }
        }
        const bodies: unknown[] = [];
        for (const r of responses) {
          const text = await r.text();
          try {
            bodies.push(JSON.parse(text));
          } catch {
            // сырое тело НЕ включаем: может содержать секреты (R2-1); только размер
            bodies.push({ __nonjson: true, bytes: text.length });
          }
        }
        // reload:101 в ЛЮБОМ ответе — истекшая сессия (R2-9), а не «не удалось»
        for (const body of bodies) {
          if (isReloadResponse(body)) {
            throw new McpError("SESSION_EXPIRED", "сессия истекла (reload:101) при сохранении через редактор", {
              hint: "выполните npm run login",
            });
          }
        }
        const json = bodies.filter((b) => !(b as { __nonjson?: boolean }).__nonjson) as {
          result?: "success" | "fail"; save_id?: string; html_code?: string;
        }[];
        if (json.length === 0) {
          throw new McpError("SITE_ERROR", "ни один ответ на сохранение не разобран");
        }
        // корреляция (R2-8): разбираем ПОСЛЕДНИЙ ответ с is_forced=1 (наш save),
        // при отсутствии — последний ответ вообще
        const forcedIdx = responses.map((r, i) => (isForced(r) ? i : -1)).filter((i) => i >= 0);
        const pickIdx = forcedIdx.length > 0 ? forcedIdx[forcedIdx.length - 1]! : responses.length - 1;
        const parsed = parseSaveResponse(json[pickIdx] as { result: "success" | "fail"; save_id?: string; html_code?: string });
        return { ok: parsed.ok, saveId: parsed.save_id, conflict: parsed.conflict };
      } finally {
        (page as unknown as { off(ev: string, fn: (r: SaveResponse) => void): void }).off("response", handler);
      }
    },
    async renderPng(options?: RenderOptions): Promise<Buffer> {
      failIfUnsafe();
      return renderPlan(page, options ?? {});
    },
    async prsLayout(model, roomId): Promise<PrsLayoutRaw> {
      failIfUnsafe();
      // единая точка assertModelSafeForEditor — перед КАЖДОЙ передачей модели в Chromium
      assertModelSafeForEditor(model as unknown as Model);
      // roomId — только как данные (window-аргумент), не в коде/селекторах; формат
      // ключа rooms2 проверен и здесь (fail-closed)
      if (!ROOM_ID_PATTERN.test(roomId)) {
        throw new McpError("INVALID_ARGUMENT", "id комнаты не формата редактора");
      }
      await page.evaluate(PAGE.clearFog);
      await page.evaluate((arg) => {
        (window as unknown as { __remplanner_arg?: unknown }).__remplanner_arg = arg;
      }, { model, roomId });
      const res = (await page.evaluate(PAGE.prsLayout)) as
        | { missing: true }
        | { layoutError: string; name: string }
        | PrsLayoutRaw;
      failIfUnsafe();
      if ("missing" in res) {
        throw new McpError("INVALID_ARGUMENT", "редактор не нашёл комнату после restore — перестройте комнаты (project_save) и повторите");
      }
      if ("layoutError" in res) {
        throw new McpError("INTERNAL", `редактор не построил раскладку развёрток (${res.layoutError}: ${res.name})`);
      }
      return res;
    },
    async waterAutoBuild(opts: { nodes: boolean; pipes: boolean }): Promise<WaterAutoBuildRaw> {
      failIfUnsafe();
      await page.evaluate(PAGE.clearFog);
      await page.evaluate((arg) => {
        (window as unknown as { __remplanner_arg?: unknown }).__remplanner_arg = arg;
      }, opts);
      const res = (await page.evaluate(PAGE.waterAutoBuild)) as WaterAutoBuildRaw;
      failIfUnsafe();
      if (res.error === "editor_incompatible") {
        throw new McpError("EDITOR_INCOMPATIBLE", "в редакторе нет запрошенных глобалов мастера водоснабжения (build_santeh_nodes/build_santeh_pipes) — страница не изменена");
      }
      if (res.error) {
        throw new McpError("SITE_ERROR", `мастер водоснабжения не сработал (${res.error}) — модель страницы не изменена или частично изменена, повторите`, {
          hint: "при повторении сверьте бандл (build_santeh_nodes/build_santeh_pipes, проба 430 п.4)",
        });
      }
      if (res.poll_timeout) {
        throw new McpError("EDITOR_COPY_UNSTABLE", "копия страницы не сошлась с живыми словарями редактора за отведённое время — результат мастера не принимается, повторите", {
          hint: "при повторении сверьте модель (model_get) — рабочая модель не менялась (preview)",
        });
      }
      return res;
    },
    async shieldAutoBuild(opts: ShieldAutoBuildOpts): Promise<ShieldAutoBuildRaw> {
      failIfUnsafe();
      // shield_item_id/shield_key — только как данные (window-аргумент); формат
      // ключа проверен здесь (fail-closed)
      if (!/^[\w-]+$/.test(opts.shield_item_id) || (opts.shield_key !== "" && !/^[\w-]+$/.test(opts.shield_key))) {
        throw new McpError("INVALID_ARGUMENT", "id предмета/ключ записи щитка не формата редактора");
      }
      await page.evaluate(PAGE.clearFog);
      await page.evaluate((arg) => {
        (window as unknown as { __remplanner_arg?: unknown }).__remplanner_arg = arg;
      }, opts);
      const res = (await page.evaluate(PAGE.shieldAutoBuild)) as ShieldAutoBuildRaw;
      failIfUnsafe();
      if (res.error === "shield_not_found") {
        throw new McpError("NOT_FOUND", `в редакторе нет записи щитка (ключ ${opts.shield_key === "" ? "по предмету " + opts.shield_item_id : opts.shield_key}) после синхронизации — создайте предмет-щиток и запись конструктора (shield_rail_add) и повторите`);
      }
      if (res.error === "shield_pair_mismatch" || res.error === "shield_ambiguous") {
        throw new McpError("SHIELD_AMBIGUOUS", `страница отвергла пару (ключ записи + id предмета) щитка (${res.error}) — до вызова мастера; модель страницы не изменена`, {
          hint: "проверьте записи щитка (model_get) — уникальная пара обязательна",
        });
      }
      if (res.error === "settings_mismatch") {
        throw new McpError("INVALID_ARGUMENT", "настройки диалога щитка на странице не совпали с запрошенными — мастер не вызывался, страница восстановлена");
      }
      if (res.error === "shield_side_effect") {
        throw new McpError("SHIELD_SIDE_EFFECT", "после мастера изменилась не только целевая запись щитка — страница откатена, результат не принимается", {
          hint: "повторите preview; при повторении сверьте бандл ($ShieldBuilder.build, проба 430 п.4)",
        });
      }
      if (res.error === "shield_snapshot_unavailable") {
        throw new McpError("EDITOR_COPY_UNSTABLE", "снимок записей щитка на странице недоступен — результат не принимается, повторите preview");
      }
      if (!res.found || res.error !== null) {
        throw new McpError("SITE_ERROR", `мастер щитка не сработал (${res.error ?? "no_shield_builder"}) — страница могла быть изменена, повторите`, {
          hint: "при повторении сверьте бандл ($ShieldBuilder.build, проба 430 п.4); щиток деструктивен — проверьте модель (model_get) перед повтором",
        });
      }
      if (res.poll_timeout) {
        throw new McpError("EDITOR_COPY_UNSTABLE", "копия страницы не стабилизировалась после мастера щитка — результат не принимается, повторите", {
          hint: "при повторении сверьте модель (model_get) — рабочая модель не менялась (preview)",
        });
      }
      return res;
    },
    async compatInfo(): Promise<CompatInfo> {
      failIfUnsafe();
      const info = await readCompat(page);
      handle.compat = info;
      return info;
    },
    async close(): Promise<void> {
      // 493 №2: отказ закрытия контекста НЕ подавляется — вызывающий должен
      // узнать, что страница не освобождена (page_closed ставится только
      // после подтверждённого закрытия)
      await context.close();
    },
  };
  return handle;
}

/**
 * Предикат видимости предметов в SVG листа (ревью v0.1.1 №3, R2-2) — единственная
 * реализация: исполняется через page.waitForFunction и в тестах на DOM-фрагменте.
 * Идентификатор сопоставляется ТОЧНО — атрибут id или data-id, равный id предмета,
 * либо точный токен класса (этап 53: у текущего редактора предмет — класс вида
 * `item_x_<id>`; этап 55, ревью №5: сопоставляется ровно токен `item_x_<id>`, а не
 * произвольный префикс «item_» с суффиксом — видимый `item_x_notsofa1` не должен
 * закрывать ожидание отсутствующего sofa1); подстрока давала ложное совпадение
 * sofa1 ↔ sofa10, когда отсутствующий sofa1 «закрывался» видимым sofa10.
 */
export function itemsRenderedInSvg(ids: string[]): boolean {
  const svg = document.querySelector("#canvas_v2_wrapper svg");
  if (!svg) return false;
  return ids.every((id) => {
    const el = [...svg.querySelectorAll("*")].find((e) => {
      if (e.getAttribute("id") === id) return true;
      if (e.getAttribute("data-id") === id) return true;
      // текущая разметка редактора (глобал 757): предмет — класс ровно `item_x_<id>`
      // (id сайта уже начинается с «_», поэтому в классе он выглядит как «__<id>»);
      // точное равенство токена исключает ложные совпадения sofa1 ↔ sofa10/sofa10x
      // и notsofa1 ↔ sofa1 (этап 55, ревью №5)
      return (e.getAttribute("class") ?? "").split(/\s+/).some((tok) => tok === id || tok === `item_x_${id}`);
    });
    if (!el) return false;
    const r = el.getBoundingClientRect();
    // ревью 413 F1: NaN/Infinity в getBoundingClientRect не встречается в реальном
    // DOM, но такой прямоугольник нельзя считать нарисованным — нечисловые размеры
    // отсекаются до всех проверок (Infinity, в отличие от NaN, проходит сравнения «> 0»)
    if (!Number.isFinite(r.width) || !Number.isFinite(r.height)) return false;
    if (r.width < 1 || r.height < 1) {
      // этап 411: экранный прямоугольник < 1 px при НЕнулевой геометрии в
      // координатах SVG (getBBox) — предмет нарисован, но мал при текущем масштабе
      // вида (редактор вписывает весь план в окно: дальняя комната пробы 406
      // уменьшила масштаб, и стояк 10×10 см стал < 1 px). Пустой/не нарисованный
      // элемент (0×0 на экране или без геометрии) по-прежнему не считается
      if (!(r.width > 0 && r.height > 0)) return false;
      let bb: { width: number; height: number } | null = null;
      try { bb = (el as unknown as { getBBox?: () => { width: number; height: number } }).getBBox?.() ?? null; } catch { bb = null; }
      if (!bb || !(bb.width > 0 && bb.height > 0)) return false;
    }
    const cs = getComputedStyle(el);
    return cs.display !== "none" && cs.visibility !== "hidden";
  });
}

/** Состояние одного ожидаемого предмета в SVG листа (этап 410, диагностика). */
export type ItemRenderStatus = "ok" | "absent" | "zero_size" | "hidden";

/** Диагностика страницы при RENDER_OUT_OF_SYNC (этап 410): какие предметы и почему
 *  не видны, какой лист активен в навигации, сколько предметов в ITEMS редактора. */
export type RenderDiag = {
  statuses: Record<string, ItemRenderStatus>;
  svg: boolean;
  activeSheet: string | null;
  itemsInEditor: number | null;
  /** Этап 411: размеры найденных элементов с экранным прямоугольником < 1 px
   *  (видимых «субпиксельных» и zero_size): экран [w,h], getBBox [w,h] в
   *  координатах SVG (null — недоступен), масштаб экрана к SVG (getScreenCTM().a). */
  sizes?: Record<string, { rect: [number, number]; bbox: [number, number] | null; scale: number | null }>;
};

/**
 * Диагностика видимости предметов (этап 410): та же проверка, что
 * itemsRenderedInSvg (точное совпадение id/data-id/токена класса, ненулевой
 * прямоугольник, display/visibility), но по КАЖДОМУ id — с причиной. Раньше
 * RENDER_OUT_OF_SYNC перечислял все ожидаемые id, и по логу нельзя было отличить
 * «не отрисован один предмет» от «не отрисован ни один» (лог 406-1). Самодостаточна
 * (исполняется через page.evaluate); совпадение с itemsRenderedInSvg — офлайн-тест
 * render-items-dom. Только чтение DOM/глобалов, страницу не меняет.
 */
export function itemsRenderDiagInPage(ids: string[]): RenderDiag {
  const svg = document.querySelector("#canvas_v2_wrapper svg");
  const statuses: Record<string, ItemRenderStatus> = {};
  const sizes: NonNullable<RenderDiag["sizes"]> = {};
  const all = svg ? [...svg.querySelectorAll("*")] : [];
  for (const id of ids) {
    const el = all.find((e) => {
      if (e.getAttribute("id") === id) return true;
      if (e.getAttribute("data-id") === id) return true;
      return (e.getAttribute("class") ?? "").split(/\s+/).some((tok) => tok === id || tok === `item_x_${id}`);
    });
    if (!el) { statuses[id] = "absent"; continue; }
    const r = el.getBoundingClientRect();
    // ревью 413 F1: та же конечность размеров, что в itemsRenderedInSvg —
    // NaN/Infinity считается не нарисованным (zero_size), согласованность — тестом
    if (!Number.isFinite(r.width) || !Number.isFinite(r.height)) { statuses[id] = "zero_size"; continue; }
    if (r.width < 1 || r.height < 1) {
      // этап 411: та же логика, что itemsRenderedInSvg — субпиксель при ненулевой
      // геометрии SVG (getBBox) считается нарисованным; размеры — в диагностику
      let bb: { width: number; height: number } | null = null;
      try { bb = (el as unknown as { getBBox?: () => { width: number; height: number } }).getBBox?.() ?? null; } catch { bb = null; }
      let scale: number | null = null;
      try {
        const m = (el as unknown as { getScreenCTM?: () => { a: number } | null }).getScreenCTM?.() ?? null;
        scale = m && Number.isFinite(m.a) ? Math.round(m.a * 1e4) / 1e4 : null;
      } catch { scale = null; }
      const rd = (v: number): number => Math.round(v * 1000) / 1000;
      sizes[id] = { rect: [rd(r.width), rd(r.height)], bbox: bb ? [rd(bb.width), rd(bb.height)] : null, scale };
      if (!(r.width > 0 && r.height > 0) || !bb || !(bb.width > 0 && bb.height > 0)) { statuses[id] = "zero_size"; continue; }
    }
    const cs = getComputedStyle(el);
    statuses[id] = cs.display !== "none" && cs.visibility !== "hidden" ? "ok" : "hidden";
  }
  let activeSheet: string | null = null;
  const nav = document.querySelector(".groups_navi_item.active");
  if (nav) {
    const tok = (nav.getAttribute("class") ?? "").split(/\s+/).find((t) => t.startsWith("plan_"));
    activeSheet = tok ? tok.slice("plan_".length).slice(0, 60) : null;
  }
  let itemsInEditor: number | null = null;
  try {
    const items = (globalThis as unknown as { ITEMS?: Record<string, unknown> }).ITEMS;
    itemsInEditor = items && typeof items === "object" ? Object.keys(items).length : null;
  } catch { itemsInEditor = null; }
  return { statuses, svg: Boolean(svg), activeSheet, itemsInEditor, sizes };
}

/** Элемент-цель скриншота render_plan. */
export type RenderTarget = { selector: string; index: number };

/**
 * Выбор элемента для скриншота плана (исполняется в page.evaluate —
 * экспортирован для офлайн-тестов с мок DOM).
 *
 * 1) главный слой плана — #main_svg. Приоритет над эвристикой «самый большой svg»:
 * оверлеи-«обложки» (svgCover/cover, 1 ребёнок) на весь холст после ресайза viewport
 * дают пустой белый PNG.
 * 2) видимый #canvas_v2_wrapper; 3) самый большой видимый svg — 505 №9: обложки
 * исключаются по ПРИЗНАКАМ (id/class «cover»), а не по числу непосредственных
 * детей: видимый svg с единственной группой геометрии может содержать весь план;
 * 4) первый видимый canvas.
 */
export function pickRenderTargetInPage(): RenderTarget | null {
  const box = (el: Element | null): { w: number; h: number } => {
    if (!el) return { w: 0, h: 0 };
    const r = el.getBoundingClientRect();
    return { w: r.width, h: r.height };
  };
  const wrapper = document.querySelector("#canvas_v2_wrapper");
  const main = document.querySelector("#main_svg");
  const mb = box(main);
  if (mb.w > 100 && mb.h > 100) return { selector: "#main_svg", index: 0 };
  if (box(wrapper).h > 50) return { selector: "#canvas_v2_wrapper", index: 0 };
  const svgs = [...(wrapper?.querySelectorAll("svg") ?? [])];
  let best = -1;
  let bestArea = 0;
  svgs.forEach((svg, i) => {
    const b = box(svg);
    if (!(b.w > 100 && b.h > 100) || b.w * b.h <= bestArea) return;
    // 505 №9: известные обложки (svgCover/cover) исключаются по признакам
    // элемента, а не по числу непосредственных детей
    const marker = `${(svg as { id?: string }).id ?? ""} ${svg.getAttribute?.("class") ?? ""}`;
    if (/cover/i.test(marker)) return;
    best = i;
    bestArea = b.w * b.h;
  });
  if (best >= 0) return { selector: "#canvas_v2_wrapper svg", index: best };
  const canvases = [...document.querySelectorAll("canvas")];
  const visIdx = canvases.findIndex((c) => { const b = box(c); return b.w > 100 && b.h > 100; });
  if (visIdx >= 0) return { selector: "canvas", index: visIdx };
  return null;
}

/**
 * Рендер плана в PNG: переключение листа, скриншот элемента #canvas_v2_wrapper.
 * Публичные точки редактора ($Project.setPlanName / $Project.focus) опциональны:
 * при отсутствии — клик по навигации листов (.groups_navi_item.plan_*).
 */
export async function renderPlan(page: Page, options: RenderOptions): Promise<Buffer> {
  const sheet = options.sheet ?? "init";
  const width = options.widthPx ?? 1600;
  await page.evaluate(PAGE.clearFog);
  await switchSheet(page, sheet);
  // предметы: draw и загрузка иконок асинхронны — ждём видимые DOM-элементы каждого
  // предмета на листе (ревью v0.1.1 №3); при таймауте PNG не отдаётся
  const itemIds = options.itemIds ?? [];
  if (itemIds.length > 0) {
    const rendered = await page.waitForFunction(itemsRenderedInSvg, itemIds, { timeout: BROWSER_TIMEOUT_MS, polling: 250 })
      .then(() => true, () => false);
    if (!rendered) {
      // этап 410: проверка не ослаблена (PNG не отдаётся), но ошибка называет
      // именно НЕ видимые предметы с причиной и активный лист навигации
      const diag = (await page.evaluate(itemsRenderDiagInPage, itemIds).catch(() => null)) as RenderDiag | null;
      const missing = diag ? itemIds.filter((id) => diag.statuses[id] !== "ok") : itemIds;
      // гонка: предметы появились между таймаутом и диагностикой — всё равно отказ
      // (картинка снималась бы без повторного ожидания), список — все ожидаемые
      const listed = missing.length > 0 ? missing : itemIds;
      const why = diag ? listed.map((id) => `${id}: ${diag.statuses[id] ?? "absent"}`) : listed;
      // ревью 413 F5: в сообщении — не больше MAX_RENDER_MISSING_LISTED первых
      // предметов, остальные — числом («и ещё K»); details.missing — полный список
      const shown = why.slice(0, MAX_RENDER_MISSING_LISTED);
      const more = why.length - shown.length;
      const whyText = more > 0 ? `${shown.join(", ")}; и ещё ${more}` : shown.join(", ");
      throw new McpError("RENDER_OUT_OF_SYNC", `предметы не отрисованы на листе «${sheet}» (не видны ${listed.length} из ${itemIds.length}: ${whyText}${diag ? `; активный лист: ${diag.activeSheet ?? "?"}` : ""}) — картинка не отдаётся`, {
        hint: "повторите render_plan; при повторении сверитесь с model_get и model_validate",
        details: {
          items: itemIds,
          missing: listed,
          sheet,
          statuses: diag?.statuses ?? null,
          svg: diag?.svg ?? null,
          active_sheet: diag?.activeSheet ?? null,
          items_in_editor: diag?.itemsInEditor ?? null,
          sizes: diag?.sizes ?? null,
        },
      });
    }
  }
  if (options.dimensions === false) {
    await page.evaluate(() => {
      const t = document.querySelector("#plannertool_ruler, .toolid16");
      if (t && t.classList.contains("active")) (t as HTMLElement).click();
    }).catch(() => {});
  }
  // Ширина скриншота — через viewport (без image-зависимостей).
  if (width !== 1600) {
    const vp = page.viewportSize();
    if (vp && vp.width !== width) {
      await page.setViewportSize({ width, height: Math.round((width * vp.height) / vp.width) });
      // 508 F6: ждать СТАБИЛЬНЫЙ ненулевой bbox (два одинаковых замера подряд) —
      // боковая панель может сохранять расхождение с viewport больше 2px и после
      // успешной раскладки: прежнее сравнение с шириной viewport приводило к
      // таймауту 3с на каждый resize, а подавление ошибки не подтверждало
      // стабильность геометрии
      await page.waitForFunction(() => {
        const m = document.querySelector("#main_svg");
        if (!m) return true;
        const r = m.getBoundingClientRect();
        if (!(r.width > 0) || !(r.height > 0)) return false;
        const g = globalThis as unknown as { __renderBboxStableKey?: string };
        const key = `${Math.round(r.width)}x${Math.round(r.height)}`;
        if (g.__renderBboxStableKey === key) return true;
        g.__renderBboxStableKey = key;
        return false;
      }, undefined, { timeout: 3000, polling: 100 }).catch(() => {});
      await page.waitForTimeout(400);
    }
  }
  // центрирование плана (T16): $Project.focus при наличии
  await page.evaluate(() => {
    const p = (window as unknown as { $Project?: { focus?: () => void } }).$Project;
    try { p?.focus?.(); } catch { /* не критично */ }
  }).catch(() => {});
  await page.waitForTimeout(600);
  // план редактора — SVG внутри #canvas_v2_wrapper; сам wrapper может иметь нулевую
  // высоту (SVG inline переполняет его) — берём первый ВИДИМЫЙ элемент (живая проба)
  const target = await page.evaluate(pickRenderTargetInPage).catch(() => null);
  if (!target) {
    throw new McpError("EDITOR_INCOMPATIBLE", "не найден видимый элемент плана (#canvas_v2_wrapper/svg/canvas)");
  }
  const el = page.locator(target.selector).nth(target.index);
  const buf = await el.screenshot({ timeout: BROWSER_TIMEOUT_MS }).catch(async (e: unknown) => {
    throw new McpError("SITE_ERROR", `скриншот плана (${target.selector}[${target.index}]) не удался (${e instanceof Error ? e.name : "ошибка"})`);
  });
  if (width !== 1600) {
    await page.setViewportSize({ width: 1600, height: 1000 }).catch(() => {});
  }
  return buf;
}

/**
 * Соответствие имён листов $Printer (новые имена) и навигации страницы (старые
 * имена, атрибут data-plan): $Project.getOldPlanName бандла 429 —
 * {a:"init",b:"break_walls",c:"create_walls",water:"waterplan",
 * plaster:"shtukaturka",floor_cap:"styazhka"}, прочие имена совпадают.
 */
export const OLD_PLAN_NAMES: Readonly<Record<string, string>> = Object.freeze({
  a: "init",
  b: "break_walls",
  c: "create_walls",
  water: "waterplan",
  plaster: "shtukaturka",
  floor_cap: "styazhka",
});

/**
 * Тело переключения листа — единственная реализация (ревью v0.1.1 №6), исполняется
 * через page.evaluate. Клик по навигации (.groups_navi_item, атрибут data-plan со
 * СТАРЫМ именем листа) — путь пользователя: он включает видимость слоёв листа
 * (живая проба 17: после $Project.setPlanName("furniture") предметы остаются
 * display:none, после клика по навигации — рисуются). setPlanName — запасной путь,
 * когда навигации нет (ревью 436 №6: для ключей $Printer класс по новому имени
 * не находится — сначала data-plan/класс по старому имени).
 *
 * Ревью 443 №4: аргумент может передаваться объектом { sheet, clickOnly } —
 * clickOnly запрещает запасной setPlanName (он присваивает plan/plans/plan_group
 * и «подтверждает» собственное присваивание, допуская печать со старыми слоями).
 * Так вызывает экспорт PNG; общий адаптер рендера передаёт строку — прежнее
 * поведение с запасным путём сохранено.
 *
 * ВАЖНО: функция сериализуется в страницу БЕЗ модульной области видимости —
 * все константы (соответствие имён) объявлены внутри тела.
 */
export function switchSheetInPage(name: string | { sheet: string; clickOnly?: boolean }): "click" | "setPlanName" | null {
  const arg = typeof name === "string" ? { sheet: name, clickOnly: false } : { sheet: name.sheet, clickOnly: name.clickOnly === true };
  // Соответствие новых имён листов $Printer старым именам навигации
  // ($Project.getOldPlanName бандла 429; прочие имена совпадают).
  const oldNames: Record<string, string> = {
    a: "init",
    b: "break_walls",
    c: "create_walls",
    water: "waterplan",
    plaster: "shtukaturka",
    floor_cap: "styazhka",
  };
  // B6 (аудит 65): имя листа не конкатенируется в CSS-селектор — перебираем
  // элементы навигации и сравниваем ТОКЕН classList и data-plan точно
  // (classList.contains сопоставляет целый токен). Значение вида "x, #unrelated"
  // не может добавить ветку селектора или выбрать чужой элемент; схема листа
  // (SHEET_NAME_PATTERN) дополнительно отсекает такие значения на границе
  // инструментов.
  const old = oldNames[arg.sheet] ?? arg.sheet;
  const wanted = `plan_${old}`;
  const items = document.querySelectorAll(".groups_navi_item");
  for (const el of items) {
    const dp = (el as HTMLElement).dataset ? (el as HTMLElement).dataset["plan"] : undefined;
    if (dp === old || el.classList.contains(wanted)) {
      (el as HTMLElement).click();
      return "click";
    }
  }
  if (arg.clickOnly) return null;
  const w = window as unknown as { $Project?: { setPlanName?: (n: string) => void } };
  if (w.$Project && typeof w.$Project.setPlanName === "function") {
    try {
      w.$Project.setPlanName(arg.sheet);
      return "setPlanName";
    } catch {
      /* не критично */
    }
  }
  return null;
}

async function switchSheet(page: Page, sheet: string): Promise<void> {
  const done = await page.evaluate(switchSheetInPage, sheet).catch(() => null);
  if (done === null && sheet !== "init") {
    throw new McpError("INVALID_ARGUMENT", `лист плана «${sheet}» не найден в навигации редактора`);
  }
}

/** Хеш содержимого бандла (для compat-лога). */
export function bundleHash(content: string): string {
  return createHash("sha256").update(content).digest("hex").slice(0, 16);
}
