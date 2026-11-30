import { constants as fsConstants, fstatSync, readSync, closeSync, lstatSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import { SCENARIO_HINT, mmInt, mmPoint } from "./context.ts";
import type { ServerContext } from "./context.ts";
import { ok, tool, type ToolDefLike as ToolDef } from "./toolkit.ts";
import { McpError } from "../errors.ts";
import { effectiveCookieValue } from "../session.ts";
import type { SessionState, SessionCookie } from "../session.ts";
import type { SessionObjectSwitch } from "../api.ts";
import { ensurePrivateDir, fsWriteCalls, inspectPath, writePrivateFile } from "../fs-safe.ts";
import { PLANS_DIR } from "../config.ts";
import { parsePlanListing } from "../variants.ts";
// Этап 433: политика корневого каталога — общий модуль (plans и exports),
// перенесена из этого файла дословно (ревью 214/216/218/222/226 — тесты plans-root).
import {
  assertRootedDirStillInside,
  planFileError,
  resolveRootedPath,
  fsCheckCalls,
  shownPath,
  type ResolvedRootedPath,
} from "../paths-root.ts";
import { PRO_TOOL_GROUPS, assertProToolAllowed } from "./pro.ts";
import { digestDiffExcerpt, exportEditorPdf, exportEditorPng, pageEditDigestInPage, PRINTER_SHEET_KEYS, publishExport, withExportLock } from "../export.ts";
import { modelHash } from "../model/canonical.ts";
import type { Page } from "playwright-core";

/** Страница редактора для экспорта (EditorHandle.page; у моков без страницы — отказ). */
function editorPage(editor: unknown): Page {
  const page = (editor as { page?: Page }).page;
  if (!page) {
    throw new McpError("EDITOR_INCOMPATIBLE", "редактор не даёт страницу для экспорта (мок без page?)");
  }
  return page;
}
import type { Model } from "../model/types.ts";
import { clearEntityCollections, replaceEntityCollections, MODEL_ENTITY_COLLECTIONS } from "../model/collections.ts";
import { MAX_PLAN_FILE_BYTES, MAX_SERVICE_COMMENT_CHARS } from "../limits.ts";
import { parseModelImport } from "../model/import-schema.ts";

// T18: инструменты сессии и проектов (design §7.1).

/**
 * B3 (аудит 65): id проекта/планировки — числовые строки (как отдаёт сайт);
 * нечисловое значение отклоняется схемой ещё до HTTP и workspace.
 */
const NUMERIC_ID = /^\d+$/;
const objectIdSchema = z.string().regex(NUMERIC_ID, "object_id — числовой id проекта (project_list/project_create)");
const planIdSchema = z.string().regex(NUMERIC_ID, "plan_id — числовой id планировки");

/**
 * B3 (аудит 65): лимит размера файла плана при импорте (проверка до чтения).
 * Значение — src/limits.ts (все лимиты входа в одном месте, B5).
 */
export { MAX_PLAN_FILE_BYTES };

/** Поля, по которым опознаётся модель в .plan (для проверки формата при импорте). */
const PLAN_MODEL_KEYS = new Set<string>([
  ...MODEL_ENTITY_COLLECTIONS,
  "v", "id", "plan_id", "total_height", "final", "rooms1", "rooms2", "floors", "plans",
]);

export type ResolvedPlanPath = ResolvedRootedPath;
export { fsCheckCalls };

/** resolvePlanPath — корень plans, расширение .plan (этап 213/214; с этапа 433
 *  общая политика живёт в src/paths-root.ts: тот же код обслуживает каталог
 *  экспорта PDF/PNG). */
export function resolvePlanPath(input: string): ResolvedPlanPath {
  return resolveRootedPath(input, PLANS_DIR, { ext: ".plan", label: "plans" });
}

/** Ревью 214 №3: повторная TOCTOU-проверка корня (см. paths-root). */
export function assertDirStillInside(res: ResolvedPlanPath): void {
  assertRootedDirStillInside(res, "plans");
}


/** Флаг O_NOFOLLOW, если платформа его поддерживает (на Windows отсутствует — 0). */
const O_NOFOLLOW = (fsConstants as { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0;

/**
 * Прочитать и разобрать файл .plan: JSON-объект с моделью ({model: …} или сама модель).
 * RAW EDITOR PAYLOAD (src/dto/model-payload.ts): формат сырого payload принадлежит
 * сайту remplanner.ru (см↔мм — см. шапку model-payload.ts); совместимость между
 * версиями сайта не гарантируется. Разбор — parseModelImport (B5).
 * `display` — как показать путь в ошибке (ревью 214 №8): относительный путь
 * согласованно сохраняет подкаталоги, абсолютный заменяется на basename.
 */
export function readPlanFile(p: string, options: { maxBytes?: number; display?: string } = {}): Model {
  const maxBytes = options.maxBytes ?? MAX_PLAN_FILE_BYTES;
  const shown = options.display ?? shownPath(p);
  // B3 (аудит 65): проверки до чтения — symlink, не-обычный файл, размер.
  let stat;
  try {
    stat = inspectPath(p);
  } catch (e) {
    throw planFileError(e, shown);
  }
  if (stat.symlink) {
    throw new McpError("INVALID_ARGUMENT", `файл является символической ссылкой, импорт отклонён: ${shown}`);
  }
  if (!stat.regular) {
    throw new McpError("INVALID_ARGUMENT", `путь не является обычным файлом: ${shown}`);
  }
  if (stat.size > maxBytes) {
    throw new McpError("INVALID_ARGUMENT", `файл слишком большой (${stat.size} байт, лимит ${maxBytes}): ${shown}`);
  }
  // Ревью 214 №3 (TOCTOU): чтение через дескриптор, открытый с O_NOFOLLOW —
  // подмена финального компонента пути на ссылку между lstat-проверкой и чтением
  // даёт ELOOP (понятный отказ), а не чтение чужого файла. Открытие — через
  // инъекционную точку fsWriteCalls (ревью 216 №10): тест подменяет файл на
  // ссылку ровно между inspectPath и открытием.
  let fd: number;
  try {
    fd = fsWriteCalls.openSync(p, fsConstants.O_RDONLY | O_NOFOLLOW);
  } catch (e) {
    throw planFileError(e, shown);
  }
  let raw: string;
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new McpError("INVALID_ARGUMENT", `путь не является обычным файлом: ${shown}`);
    }
    // Ревью 214 №7 (hardlink): жёсткая ссылка внутри plans может указывать на
    // файл вне корня того же пользователя; такие файлы при импорте отклоняются.
    if (st.nlink > 1) {
      throw new McpError("INVALID_ARGUMENT", `файл имеет несколько жёстких ссылок (${st.nlink}), импорт отклонён: ${shown}`);
    }
    if (st.size > maxBytes) {
      throw new McpError("INVALID_ARGUMENT", `файл слишком большой (${st.size} байт, лимит ${maxBytes}): ${shown}`);
    }
    const buf = Buffer.alloc(st.size);
    let offset = 0;
    while (offset < st.size) {
      const n = readSync(fd, buf, offset, st.size - offset, offset);
      if (n === 0) break;
      offset += n;
    }
    raw = buf.toString("utf8", 0, offset);
  } catch (e) {
    if (e instanceof McpError) throw e;
    throw planFileError(e, shown);
  } finally {
    closeSync(fd);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    throw planFileError(e, shown);
  }
  const root = parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : null;
  const model = (root !== null && (root["model"] ?? root)) as unknown;
  // минимальная проверка формата (M3 ревью 150): модель — объект, содержащий
  // хотя бы одно известное поле модели (коллекция сущностей, plan_id, total_height,
  // floors/plans); иначе JSON валиден, но это не план
  if (
    model === null || typeof model !== "object" || Array.isArray(model) ||
    !Object.keys(model as Record<string, unknown>).some((k) => PLAN_MODEL_KEYS.has(k))
  ) {
    throw new McpError("INVALID_ARGUMENT", `файл не является планом (JSON модели): ${shown}`);
  }
  // B5 (аудит 65): структурная валидация модели (Zod-схема, лимиты сущностей,
  // конечные числа/диапазоны, глубина) вместо TS-cast; неизвестные поля
  // редактора сохраняются (passthrough). Ошибка — INVALID_ARGUMENT с путём поля.
  return parseModelImport(model) as Model;
}

export function projectTools(ctx: ServerContext): Record<string, ToolDef> {
  // Тарифный гейт PRO (этап 328, единый реестр src/server/pro.ts): экспорт
  // чертежей PDF/PNG — PRO (coverage §3, проба 430d). Анонимный проект равен
  // бесплатному тарифу (design §4), неизвестный тариф — бесплатный.
  const proGate = async (tool: string): Promise<void> => {
    // этап 486: группа ищется по имени инструмента (мастера автопостроения —
    // свои группы реестра pro.ts), для экспорта поведение прежнее
    const group = PRO_TOOL_GROUPS.find((g) => g.tools.includes(tool));
    if (!group) throw new McpError("INTERNAL", `инструмент ${tool} отсутствует в реестре PRO (src/server/pro.ts)`);
    await assertProToolAllowed(ctx, ctx.workspaceOrNull?.project ?? null, tool, group.label);
  };

  return {
    auth_status: tool(
      "Статус сессии remplanner: вошли ли в аккаунт, тариф (free/pro), режим (account/anon/offline), лимит проектов. " +
        "Вызывайте первым, чтобы понять режим работы: в режиме anon проекты анонимные (живут в cookies, ~до месяца), " +
        "в режиме account — проекты вашего аккаунта (на бесплатном тарифе только 1 проект). " +
        "Офлайн-режим (переменная REMPLANNER_OFFLINE_FIXTURE) — только для проверки инструментов без сайта.",
      {},
      async () => ok(await ctx.authStatusFresh()),
    ),

    project_list: tool(
      "Список проектов аккаунта (нужен вход, анонимные проекты не перечисляются). " +
        "Возвращает object_id, название, дату обновления, число этажей и планировок.",
      {},
      async () => ok(await ctx.listProjects()),
    ),

    project_create: tool(
      "Создать НОВЫЙ анонимный проект и сразу открыть его (project_open не нужен). " +
        "Название задаётся в ЛК сайта вручную — у анонимных проектов его нет. " +
        "Проект привязан к cookie-сессии сервера (~/.remplanner-mcp/state.anon.json) и не попадает в аккаунт пользователя. " +
        "Дальше: room_add_rect → opening_add → item_add → model_validate → render_plan → project_save.",
      {
        units: z.enum(["cm", "mm"]).optional().describe("единицы проекта на сайте (модель всегда в мм); по умолчанию cm"),
      },
      async (args) => {
        void args;
        const created = await ctx.createAnon();
        return ok({ ...created, hint: "проект создан и открыт; правки сохраняйте project_save" });
      },
    ),

    project_open: tool(
      "Открыть проект: каноническая модель читается с сервера (GET), возвращается компактная модель " +
        "(стены W1.., комнаты R1.. с площадями, предметы I1..). Все дальнейшие инструменты работают с открытым проектом. " +
        "Повторный project_open перечитывает сервер и СБРАСЫВАЕТ несохранённые правки (это способ отказаться от правок). " +
        "Если сервер отдал непустой проект (save_id > 0 или непустой data), а модель разобралась пустой — ошибка MODEL_PARSE_EMPTY. " +
        "warnings предупреждает о строках модели (имена пользовательских листов, подписи изображений), которые редактор " +
        "вставляет в HTML без экранирования: с таким проектом редактор не запускается — сохранение и render_plan заблокированы.",
      {
        object_id: objectIdSchema.describe("id проекта (project_list или project_create)"),
        plan_id: planIdSchema.optional().describe("id планировки; по умолчанию основной"),
      },
      async (args) => {
        const objectId = args["object_id"] as string;
        const explicitPlanId = args["plan_id"] as string | undefined;
        // 505 №8: смена проекта сериализуется (мьютекс на open) — пересекающиеся
        // project_open не подменяют cookies между переходом и выбором плана
        return ctx.withOpenLock(async () => {
        // 504: cookie сессии на другой объект — штатное переключение «текущего»
        // объекта (тот же переход, что кнопка «открыть» в ЛК): GET /client/ →
        // ссылка /planner/oid<id>o<token>/ с захватом Set-Cookie. Без него
        // страница редактора и перечень планировок открывались бы по объекту
        // из cookie (render/save падали бы EDITOR_PROJECT_MISMATCH — гарды
        // срабатывали, но пользовательский сценарий «открыть проект» был
        // заблокирован). Только чтение: модели не меняются.
        // 505 №8: переход выполняется на КОПИИ сессии и ПРОВЕРЯЕТСЯ (object_id
        // в cookies == запрошенному, иначе ошибка); cookies публикуются в живую
        // сессию только вместе с проверенной моделью — при любой неудаче
        // сессия не меняется. 508 №8: сбой обязательного переключения объекта
        // завершает операцию ДО принятия модели (не предупреждение).
        // 508 F5: широкого catch больше нет — он глотал и ошибки переключения,
        // и ошибки чтения файла сессии, и вел к реальному GET с пустыми
        // cookies; офлайн-режим останавливается до ЛЮБЫХ сетевых операций.
        if (ctx.mode === "offline") {
          throw new McpError("AUTH_REQUIRED", "офлайн-режим: сетевые операции недоступны — project_open открывает проект с сайта (офлайн-фикстура открывается автоматически без project_open)", {
            hint: "уберите REMPLANNER_OFFLINE_FIXTURE для работы с сайтом",
          });
        }
        let liveSession: SessionState | null = null;
        let pendingCookies: SessionCookie[] | null = null;
        const session = ctx.session();
        liveSession = session;
        if (session.account === true) {
          // 508 F3: эффективная cookie объекта (срок/домен) — истёкшая object_id
          // не считается «объект уже выбран»
          const cookieObject = effectiveCookieValue(session, "object_id");
          if (cookieObject !== objectId) {
            let switched: SessionObjectSwitch;
            try {
              switched = await ctx.switchSessionObject(session, objectId);
            } catch (e) {
              // 508 №8: смена объекта обязательна (cookie сессии на другой объект) —
              // при сбое перехода операция ЗАВЕРШАЕТСЯ ДО принятия модели (прежний
              // код открывал проект со старой сессией, и следующий render падал бы
              // EDITOR_PROJECT_MISMATCH). Наружу — только код (сообщение транспорта
              // может нести маршрут перехода, ревью 505 №1).
              const code = e instanceof McpError ? e.code : "SITE_ERROR";
              throw new McpError("SITE_ERROR", `текущий объект сессии не переключен на запрошенный (штатный переход «открыть» из ЛК): ошибка ${code} — открытие отменено`);
            }
            pendingCookies = switched.cookies;
          }
        }
        // 505 №8: выбор плана и проверка привязки — в контексте cookies ПОСЛЕ
        // перехода (черновик), живая сессия ещё прежняя
        const planSession: SessionState = pendingCookies !== null
          ? { cookies: pendingCookies, account: liveSession?.account === true }
          : liveSession ?? { cookies: [] };
        // 503/505 №7: планировка — явный plan_id (ЛЮБОЙ, включая «1»), иначе
        // cookie object_plan_id при совпадении object_id, иначе «1»
        // (см. ServerContext.resolvePlanId). Отсутствие аргумента и явный «1»
        // различаются: явный выбор пользователя cookie не подменяет.
        const planId = ctx.resolvePlanId(objectId, explicitPlanId, planSession);
        // 468 (P1) + 504: привязка plan_id к объекту — ДО переключения рабочего
        // пространства и ТОЛЬКО по достоверному источнику — ответу API модели
        // (GET /setup/api/planner/): он отдаёт модель ИМЕННО запрошенной пары
        // независимо от cookie сессии (проба 504). Перечень страницы /planner/
        // используется ТОЛЬКО как независимое подтверждение из ПРОВЕРЕННОГО
        // контекста объекта (cookie object_id == objectId после перехода
        // «открыть»): он формируется из cookie сессии — при cookie на чужой
        // объект перечень чужой и подтверждением не служит. Проверяются ВСЕ
        // ветки выбора — явный plan_id, план из cookie и умолчание «1».
        // Признаки привязки:
        //  1) echo object_id/plan_id ответа совпадает с запрошенной парой;
        //  2) непустая модель несёт собственные id той же пары (model.id,
        //     model.plan_id — гард пары 323 N5): сервер отдаёт план по plan_id
        //     БЕЗ учёта object_id (проба 504, шаг 3: чужой план возвращается
        //     с echo запрошенного объекта) — ловит только тело модели;
        //     id «0» (проект без сохранений) положительным свидетельством не
        //     считается;
        //  3) 505 №5/№6: отсутствующий/нулевой id объекта или пустое тело —
        //     привязка НЕ доказана echo (он повторяет запрос даже для чужого
        //     плана): нужно независимое подтверждение конкретной пары — план в
        //     ПОЛНОМ перечне объекта из проверенного cookie-контекста; иначе
        //     явный отказ «пара не подтверждена». Пустой существующий вариант
        //     открывается, отсутствующий — NOT_FOUND.
        // 505 №4: открытие атомарно — привязка проверяется на ОДНОМ снимке
        // (единственный GET), и ЭТОТ ЖЕ снимок передаётся в ctx.open: второго
        // чтения нет, «первый GET упал — второй принёс чужую модель» исключено.
        // Ошибка чтения модели — отказ открытия (fail-closed), прежний
        // workspace не трогается (раньше открытие продолжалось со вторым GET).
        const loaded = await ctx.loadPlanModel(planSession, objectId, planId);
        if (loaded.object_id !== objectId || loaded.plan_id !== planId) {
          throw new McpError(
            "NOT_FOUND",
            `сервер вернул пару object/plan ${loaded.object_id}/${loaded.plan_id} вместо запрошенной ${objectId}/${planId} — привязка plan_id к объекту не подтверждена`,
            { details: { reason: "plan_pair_mismatch", object_id: objectId, plan_id: planId, returned_object_id: loaded.object_id, returned_plan_id: loaded.plan_id } },
          );
        }
        // чужие положительные id тела — отказ раньше подтверждения перечнем
        const bodyId = String(loaded.model["id"] ?? "");
        const bodyPlanId = String(loaded.model["plan_id"] ?? "");
        if (loaded.data_empty !== true) {
          const mismatch: string[] = [];
          if (/^[1-9]\d*$/.test(bodyId) && bodyId !== objectId) mismatch.push(`model.id ${bodyId} ≠ ${objectId}`);
          if (/^[1-9]\d*$/.test(bodyPlanId) && bodyPlanId !== planId) mismatch.push(`model.plan_id ${bodyPlanId} ≠ ${planId}`);
          if (mismatch.length > 0) {
            throw new McpError(
              "NOT_FOUND",
              `модель планировки ${planId} несёт id другой пары (${mismatch.join(", ")}) — план принадлежит другому объекту, открытие чужой модели запрещено`,
              { details: { reason: "model_body_mismatch", object_id: objectId, plan_id: planId } },
            );
          }
        }
        // тело модели подтверждает пару только ПОЛОЖИТЕЛЬНЫМИ id той же пары;
        // пустая data при числовом save_id>0 телом не подтверждается вовсе
        const bodyConfirmed =
          loaded.data_empty !== true &&
          /^[1-9]\d*$/.test(bodyId) && bodyId === objectId &&
          /^[1-9]\d*$/.test(bodyPlanId) && bodyPlanId === planId;
        const emptyUnconfirmed =
          loaded.data_empty === true && /^[1-9]\d*$/.test(loaded.save_id);
        // 508: отсутствующий save_id — НЕОПРЕДЕЛЁННАЯ ревизия, а не «никогда
        // не сохранявшийся проект» (save_id=0): отсутствие поля не доказывает
        // нулевую ревизию — требуется подтверждение пары, иначе явная ошибка
        // неполного ответа сайта
        const revisionUnknown = loaded.save_id === "";
        // пустая data при save_id=0 — никогда не сохранявшийся проект (468-1:
        // подпись несуществующего plan_id — save_id>0); подтверждение не требуется
        if (emptyUnconfirmed || revisionUnknown || (!bodyConfirmed && loaded.data_empty !== true)) {
          // 505 №5/№6: отсутствующий/нулевой id объекта или пустое тело —
          // привязка НЕ доказана echo (он повторяет запрос даже для чужого
          // плана): нужно независимое подтверждение конкретной пары — план в
          // ПОЛНОМ перечне объекта из проверенного cookie-контекста
          // (cookie object_id == запрошенному объекту); иначе явный отказ.
          // 508 F3: эффективная cookie объекта (срок/домен) — перечень чужого
          // объекта при истёкшей object_id подтверждением пары не служит
          const cookieObject = effectiveCookieValue(planSession, "object_id");
          let confirmed = false;
          let listingComplete = false;
          if (cookieObject === objectId) {
            let listing: ReturnType<typeof parsePlanListing>;
            try {
              listing = parsePlanListing(await ctx.plannerPage(planSession, objectId, planId));
            } catch (e) {
              // 508 №6: сетевой сбой чтения перечня (таймаут, 403/429, сеть) —
              // исходный безопасный код ошибки (TIMEOUT/CAPTCHA_REQUIRED/
              // RATE_LIMITED/SITE_ERROR), а не NOT_FOUND: отказ от открытия
              // сохраняется, но причина — сеть, а не отсутствие планировки
              if (e instanceof McpError) throw e;
              throw new McpError("SITE_ERROR", `перечень планировок не прочитан (${e instanceof Error ? e.name : "ошибка"}) — открытие отменено, привязка plan_id к объекту не подтверждена`);
            }
            // 508 №6: неполный перечень (обрезанная/нераспознанная страница) —
            // отдельный код: NOT_FOUND обоснован ТОЛЬКО при полном перечне
            // без запрошенной планировки
            if (!listing.complete) {
              throw new McpError("SITE_ERROR", "перечень планировок объекта неполный (страница обрезана или не распознана) — открытие отменено, привязка plan_id к объекту не подтверждена", {
                details: { reason: "listing_incomplete", object_id: objectId, plan_id: planId },
              });
            }
            listingComplete = true;
            confirmed = listing.plans.some((p) => p.plan_id === planId);
          }
          if (!confirmed) {
            if (listingComplete) {
              // полный перечень объекта прочитан, плана в нём нет — отсутствие
              // планировки доказано (NOT_FOUND обоснован, 508 №6)
              throw new McpError(
                "NOT_FOUND",
                `планировки ${planId} нет в полном перечне планировок объекта ${objectId} (save_id ${loaded.save_id}) — сайт молча отдаёт пустую модель на несуществующий plan_id; передайте существующий plan_id (variant_list / project_list)`,
                { details: { reason: "empty_unconfirmed", object_id: objectId, plan_id: planId, save_id: loaded.save_id } },
              );
            }
            if (revisionUnknown) {
              // 508: отсутствие save_id — неопределённая ревизия (неполный
              // ответ сайта), а не «никогда не сохранявшийся проект»
              throw new McpError(
                "SITE_ERROR",
                `в ответе сайта нет save_id (ревизия не определена), а независимое подтверждение пары ${objectId}/${planId} из контекста объекта недоступно — открытие отменено`,
                { details: { reason: "missing_save_id", object_id: objectId, plan_id: planId } },
              );
            }
            if (emptyUnconfirmed) {
              throw new McpError(
                "NOT_FOUND",
                `планировка ${planId} объекта ${objectId} вернулась пустой (save_id ${loaded.save_id}), а пара не подтверждена перечнем объекта — сайт молча отдаёт пустую модель на несуществующий plan_id; передайте существующий plan_id (variant_list / project_list)`,
                { details: { reason: "empty_unconfirmed", object_id: objectId, plan_id: planId, save_id: loaded.save_id } },
              );
            }
            throw new McpError(
              "NOT_FOUND",
              `модель планировки ${planId} не несёт id запрошенной пары (id объекта/плана отсутствуют или нулевые), а независимое подтверждение из контекста объекта недоступно — пара не подтверждена, открытие чужой модели запрещено`,
              { details: { reason: "pair_unconfirmed", object_id: objectId, plan_id: planId } },
            );
          }
        }
        const res = await ctx.open(objectId, planId, { loaded });
        // 505 №8: публикация сессии ТОЛЬКО вместе с проверенной моделью —
        // cookies перехода оседают в живой сессии после успешного открытия
        if (pendingCookies !== null && liveSession !== null) {
          liveSession.cookies = pendingCookies;
        }
        return ok(res);
        });
      },
    ),

    project_save: tool(
      "Сохранить открытый проект на сервер. Порядок: model_validate → project_save. " +
        "Перед записью делается снимок модели в ~/.remplanner-mcp/backups/. " +
        "Ответ содержит will_delete — сколько объектов серверной версии будет удалено " +
        "(walls, openings и по коллекции на каждый публичный ключ model_get: items, pillars, rigels, gas_lines, pipes, " +
        "terrace_borders, territory_borders, level_holes, led_strips, stripes_light, line_strips, cables, rulers, comments, " +
        "warm_floors, pipes_warm_floor, pipes_conditioner, pipes_heat, pipes_ventilation) — " +
        "и warnings; проверьте их, если модель открыта не с нуля. " +
        "Если save_id на сервере новее (правки в другой вкладке сайта) — ошибка SAVE_CONFLICT: " +
        "не форсируйте вслепую — сначала перечитайте проект (project_open) или спросите пользователя; " +
        "принудительная запись поверх чужих правок — только явный force: true. " +
        "Сохранение проекта, открытого с пустой моделью при непустой серверной, блокируется без force. " +
        "Ограничение сайта: не чаще одного сохранения в 5 секунд. Свежая модель на сервере после сохранения проверяется автоматически.",
      {
        force: z.boolean().optional().describe("принудительная запись при SAVE_CONFLICT (по умолчанию false)"),
        comment: z.string().max(MAX_SERVICE_COMMENT_CHARS).optional().describe("служебный комментарий (в бэкап-снимок)"),
      },
      async (args) => {
        void args["comment"];
        const res = await ctx.workspace().save({ force: args["force"] === true });
        return ok(res);
      },
    ),

    project_rename: tool(
      "Переименовать проект аккаунта (нужен вход). Не работает с анонимными проектами. Название ≤ 40 символов.",
      {
        object_id: objectIdSchema,
        title: z.string().min(1).max(40),
      },
      async (args) => {
        await ctx.rename(args["object_id"] as string, args["title"] as string);
        return ok({ renamed: args["object_id"] });
      },
    ),

    project_export_plan: tool(
        "Экспортировать текущую планировку в файл .plan (JSON сырой модели сайта в см). " +
        "scope current — модель без обёртки, scope full — {model, saved_at}; в обеих ветках " +
        "поля одинаковы, разница только в обёртке. " +
        "path — путь ОТНОСИТЕЛЬНО корневого каталога plans (~/.remplanner-mcp/plans, рядом с backups/renders), " +
        "например kitchen.plan или 2026/kitchen.plan; подкаталоги создаются сами. " +
        "Абсолютный путь принимается, только если он внутри каталога plans. Выход за корень (..), " +
        "символические ссылки (в любом компоненте пути и на сам корень plans), пути вида ~/…, " +
        "расширение кроме .plan отклоняются. " +
        "Файл можно позже импортировать project_import_plan.",
      {
        path: z.string().min(1).describe(
          "путь к файлу (.plan) относительно каталога plans (~/.remplanner-mcp/plans), например kitchen.plan или 2026/kitchen.plan; " +
            "абсолютный — только внутри plans; .., ~/… и symlink запрещены",
        ),
        scope: z.enum(["current", "full"]).optional().describe("current — сырая модель без обёртки, full — {model, saved_at}; поля одинаковы, обе в см (по умолчанию full)"),
      },
      async (args) => {
        const ws = ctx.workspace();
        const scope = (args["scope"] as string | undefined) ?? "full";
        // resolvePlanPath сам переводит ошибки ФС в понятные McpError (ревью 214)
        const resolved = resolvePlanPath(args["path"] as string);
        // RAW EDITOR PAYLOAD (src/dto/model-payload.ts): обе ветки — сырая модель
        // сайта в см, формат принадлежит сайту; scope=current — модель без обёртки,
        // scope=full — {model, saved_at}
        const payload = scope === "current" ? ws.model : { model: ws.model, saved_at: new Date().toISOString() };
        try {
          // ревью 214 №3 (TOCTOU): повторная проверка корня до mkdir/chmod и записи
          assertDirStillInside(resolved);
          // подкаталоги внутри корня plans создаются (0700)
          ensurePrivateDir(dirname(resolved.absolute));
          assertDirStillInside(resolved);
          // B3/B4 (аудит 65): атомарная запись, 0600, отказ на symlink/не-обычную цель.
          writePrivateFile(resolved.absolute, JSON.stringify(payload, null, 1));
        } catch (e) {
          if (e instanceof McpError) throw e;
          throw planFileError(e, resolved.relative, "export");
        }
        return ok({ path: resolved.absolute, relative_path: resolved.relative, scope, bytes: JSON.stringify(payload).length });
      },
    ),

    // ---------- экспорт чертежей для бригады (этап 433; PRO — реестр pro.ts) ----------
    //
    // PDF: клиентский $Printer.on() (механика пробы 430d, отчёт 430 п.2) — рендер
    // страниц SVG→jsPDF + ВРЕМЕННАЯ запись на сервер: чанки POST
    // /setup/api/planner/pdf_file_api/, затем GET pdf_download (endpoint
    // временный; файл отправляется на сервер сайта, срок хранения НЕИЗВЕСТЕН —
// ревью 436 minor 9). PNG — клиентский
    // $Printer.png(), на сервер не пишет. Оба — PRO (coverage §3): на тарифе
    // без PRO инструмент закрыт тарифным гейтом (код — только в pro.ts). Экспорт не меняет модель: sig до/после.

    project_export_pdf: tool(
      "Экспортировать PDF-альбом чертежей открытого проекта (для бригады). PRO-инструмент: на тарифе без PRO он недоступен (тарифный гейт). " +
        "Листы — ключи $Printer.plans редактора (a, b, c, rooms, radiators, furniture, santeh, water, sockets, light, " +
        "light_connections, warm_floor, conditioners, shield, security, ventilation, cables, floor, walls, ceiling, " +
        "hydroisolation, isolation, plaster, floor_cap, projections); без sheets — ВСЕ НЕПУСТЫЕ листы (эвристика редактора " +
        "дополняется профильными сущностями рабочей модели — старый фонд radiator_old/вода виден даже с props.plan={a}). " +
        "orientation: p (книжная, по умолчанию) | l (альбомная, A3). cover: {title, author} — титул " +
        "обложки и автор (строки проверяются белым списком опасных строк — редактор вставляет их без экранирования); " +
        "титул или автор добавляют страницу обложки (без cover обложки нет). " +
        "legends: false — убрать легенды листов (по умолчанию как в редакторе). " +
        "ВНИМАНИЕ: PDF рендерится клиентски, но файл ОТПРАВЛЯЕТСЯ НА СЕРВЕР сайта (POST pdf_file_api, GET " +
        "pdf_download) — endpoint временный, СРОК ХРАНЕНИЯ файла на сервере НЕИЗВЕСТЕН. " +
        "out_path — путь (.pdf) относительно каталога exports (~/.remplanner-mcp/exports, рядом с plans/renders); " +
        "абсолютный — только внутри exports; .., ~/… и symlink запрещены; по умолчанию <object_id>-<дата>.pdf в exports. " +
        "Редактор открывается сам и синхронизируется с текущей моделью (как перед render_plan). Экспорт не сохраняет и не меняет модель. " +
        "После неопределённого завершения экспорта (таймаут download) страница не переиспользуется — следующий экспорт откроет редактор заново, " +
        "поэтому поздний файл старого заказа не попадёт в новый. " +
        "Ответ: {path, relative_path, bytes, pages, sheets, suggested_filename}. Таймаут download — до 6 минут: PDF " +
        "из всех листов может собираться несколько минут.",
      {
        sheets: z.array(z.enum(PRINTER_SHEET_KEYS as [string, ...string[]])).optional()
          .describe("ключи листов $Printer.plans (по умолчанию — все непустые листы)"),
        orientation: z.enum(["p", "l"]).optional().describe("p — книжная (по умолчанию), l — альбомная (A3)"),
        cover: z.object({
          title: z.string().min(1).max(120).optional().describe("титул обложки (по умолчанию «Альбом чертежей»)"),
          author: z.string().min(1).max(120).optional().describe("автор на обложке"),
        }).optional().describe("обложка/титульная страница"),
        legends: z.boolean().optional().describe("легенды листов (по умолчанию как в редакторе; false — скрыть)"),
        out_path: z.string().min(1).optional().describe(
          "путь к файлу (.pdf) относительно каталога exports (~/.remplanner-mcp/exports), например 2026/kitchen.pdf; " +
            "абсолютный — только внутри exports; .., ~/… и symlink запрещены",
        ),
      },
      async (a) => {
        const ws = ctx.workspace();
        await proGate("project_export_pdf");
        // ревью 443 №2: блокировка уровня обработчика — подготовка
        // (normalize/restore/draw), оба снимка, запуск $Printer, ожидание
        // download и восстановление настроек — всё под одним замком; второй
        // экспорт не меняет страницу, пока первый ждёт download
        return withExportLock(ws, async () => {
          // экспорт не должен менять рабочую модель (ревизия рабочей копии — minor 8)
          const before = modelHash(ws.model);
          // №2: та же подготовка/сверка рендера, что перед render_plan, но без
          // записи на сайт; «загрязнённая» прошлым экспортом страница штатно
          // закрывается и открывается заново (ревью 443 №1)
          const editor = (await ws.prepareExportEditor()).editor;
          const page = editorPage(editor);
          // minor 8: канонический снимок редактируемых данных СТРАНИЦЫ вокруг печати
          const pageBefore = await page.evaluate(pageEditDigestInPage);
          const prepared = await exportEditorPdf(page, {
            sheets: a["sheets"] as string[] | undefined,
            orientation: a["orientation"] as "p" | "l" | undefined,
            cover: a["cover"] as { title?: string; author?: string } | undefined,
            legends: a["legends"] as boolean | undefined,
            out_path: a["out_path"] as string | undefined,
          }, ws.project!.objectId, { model: ws.model });
          const pageAfter = await page.evaluate(pageEditDigestInPage);
          if (pageAfter !== pageBefore) {
            throw new McpError("INTERNAL", "страница редактора изменилась во время экспорта — файл не отдаётся", {
              details: { check: "page_edit_digest", diff: digestDiffExcerpt(pageBefore, pageAfter) },
            });
          }
          if (modelHash(ws.model) !== before) {
            throw new McpError("INTERNAL", "экспорт изменил рабочую модель (sig до/после расходится) — файл не отдаётся");
          }
          // minor 8: файл публикуется ЕДИНСТВЕННОЙ точкой после всех проверок
          const res = publishExport(prepared);
          return ok({
            path: res.path, relative_path: res.relative, bytes: res.bytes, pages: res.pages,
            sheets: res.sheets, suggested_filename: res.suggested_filename,
          });
        });
      },
    ),

    project_export_png: tool(
      "Экспортировать PNG одного листа чертежа (клиентский $Printer.png(), на сервер не пишет). PRO-инструмент: на тарифе без PRO он недоступен (тарифный гейт). " +
        "sheet — ключ листа $Printer.plans (a, b, c, rooms, radiators, … — см. project_export_pdf); без sheet — текущий лист редактора " +
        "(в ответе sheets — фактический активный лист). Переход на лист — только штатным кликом по пункту меню редактора: " +
        "если пункта нет, инструмент отказывает (печать со старыми слоями не допускается). " +
        "out_path — путь (.png) относительно каталога exports (~/.remplanner-mcp/exports); абсолютный — только внутри exports; " +
        ".., ~/… и symlink запрещены; по умолчанию <object_id>-<дата>.png в exports. " +
        "Редактор открывается сам и синхронизируется с текущей моделью (как перед render_plan). Экспорт не сохраняет и не меняет модель. " +
        "После неопределённого завершения экспорта (таймаут) страница не переиспользуется — редактор открывается заново. " +
        "Ответ: {path, relative_path, bytes, sheets, png: {width, height}, suggested_filename}.",
      {
        sheet: z.enum(PRINTER_SHEET_KEYS as [string, ...string[]]).optional()
          .describe("ключ листа $Printer.plans (по умолчанию — текущий лист редактора)"),
        out_path: z.string().min(1).optional().describe(
          "путь к файлу (.png) относительно каталога exports (~/.remplanner-mcp/exports); " +
            "абсолютный — только внутри exports; .., ~/… и symlink запрещены",
        ),
      },
      async (a) => {
        const ws = ctx.workspace();
        await proGate("project_export_png");
        // ревью 443 №2: блокировка уровня обработчика (см. project_export_pdf)
        return withExportLock(ws, async () => {
          const before = modelHash(ws.model);
          // №2: та же подготовка/сверка рендера, что перед render_plan;
          // «загрязнённая» страница — штатное закрытие и повторный запуск (443 №1)
          // M1 (448): заданный лист PNG — подготовка подавляет автопереход
          // редактора на лист из cookie (do_change_plan:false в restore)
          const editor = (await ws.prepareExportEditor({ pngSheet: a["sheet"] as string | undefined })).editor;
          const page = editorPage(editor);
          const pageBefore = await page.evaluate(pageEditDigestInPage);
          const prepared = await exportEditorPng(page, {
            sheet: a["sheet"] as string | undefined,
            out_path: a["out_path"] as string | undefined,
          }, ws.project!.objectId);
          const pageAfter = await page.evaluate(pageEditDigestInPage);
          if (pageAfter !== pageBefore) {
            throw new McpError("INTERNAL", "страница редактора изменилась во время экспорта — файл не отдаётся", {
              details: { check: "page_edit_digest", diff: digestDiffExcerpt(pageBefore, pageAfter) },
            });
          }
          if (modelHash(ws.model) !== before) {
            throw new McpError("INTERNAL", "экспорт изменил рабочую модель (sig до/после расходится) — файл не отдаётся");
          }
          const res = publishExport(prepared);
          return ok({
            path: res.path, relative_path: res.relative, bytes: res.bytes,
            sheets: res.sheets, png: res.png, suggested_filename: res.suggested_filename,
          });
        });
      },
    ),

    // ---------- мастера «Построить автоматически» — ТОЛЬКО ПРЕДПРОСМОТР (этап 491; PRO — реестр pro.ts) ----------
    //
    // Мастер исполняется настоящим кодом редактора в ОТДЕЛЬНОЙ одноразовой странице
    // (новый контекст того же браузера с той же сессией, модель-копия; закрытие в
    // finally), запросы-записи из неё блокируются гадом маршрутов. Рабочая модель,
    // общая страница редактора MCP и сайт НЕ меняются. Ответ — ПРЕДЛОЖЕНИЕ (полный
    // дифф по всему проекту, без фильтров) и подсказка по существующим инструментам
    // MCP. Применение — вручную/точечными инструментами (item_add, pipe_add, shield_*).

    water_auto_build_preview: tool(
      "Предпросмотр «Построить узлы и трубы воды автоматически» (мастера редактора «Построить узлы»/«Построить трубы»). ТОЛЬКО ПРЕДПРОСМОТР — ничего не применяет и не сохраняет. PRO-инструмент: на тарифе без PRO он недоступен (тарифный гейт). " +
        "Мастер build_santeh_nodes/build_santeh_pipes исполняется в ОТДЕЛЬНОЙ одноразовой странице редактора на модели-копии: рабочая модель, общая страница редактора и сайт НЕ меняются; запросы-записи из одноразовой страницы блокируются (blocked_writes). " +
        "Ответ — ПРЕДЛОЖЕНИЕ по всему проекту, без фильтров: что мастер добавил бы (added_nodes/added_collectors/added_pipes), удалил бы (removed_items/removed_pipes), перенёс бы (moved_nodes), объединил бы (merged_nodes) — и подсказка, какими существующими инструментами MCP это воспроизвести (item_add, pipe_add, item_update, item_delete, pipe_delete). " +
        "Мастер расставляет точки воды (водорозетки) от установленной сантехники и строит трубы water_pipe/water_hot_pipe/drainage_pipe " +
        "и коллекторы waterspot_collector от стояков (water, water_column_*, drainage_column, ceiling_water). nodes: false — только трубы; " +
        "pipes: false — только узлы (по умолчанию оба). " +
        "warnings — ключи предупреждений мастера (auto_build_*_no_pillars и т.п.). Применение результата — вручную/точечными инструментами MCP либо в редакторе.",
      {
        nodes: z.boolean().optional().describe("строить узлы/водорозетки от сантехники (по умолчанию true)"),
        pipes: z.boolean().optional().describe("строить трубы и коллекторы от стояков (по умолчанию true)"),
      },
      async (a) => {
        const ws = ctx.workspace();
        await proGate("water_auto_build_preview");
        // одноразовая страница-предпросмотр изолирована от общей, но блокировка
        // уровня обработчика сохранена (443 №2): страница, мастер и забор копии —
        // под одним замком
        return withExportLock(ws, async () => {
          const res = await ws.waterAutoBuild({
            nodes: a["nodes"] as boolean | undefined,
            pipes: a["pipes"] as boolean | undefined,
          });
          return ok(res);
        });
      },
    ),

    shield_auto_build_preview: tool(
      "Предпросмотр «Построить автоматически» электрощитка (мастер редактора на листе «Электрощиток»). ТОЛЬКО ПРЕДПРОСМОТР: ничего не применяет и не сохраняет; применение мастера удалено (этап 491). PRO-инструмент (старшие тарифы): на тарифе без PRO он недоступен (тарифный гейт). " +
        "Мастер $ShieldBuilder.build исполняется в ОТДЕЛЬНОЙ одноразовой странице редактора на модели-копии: рабочая модель, общая страница редактора и сайт НЕ меняются; запросы-записи из одноразовой страницы блокируются (blocked_writes). " +
        "Ответ — ПРЕДЛОЖЕНИЕ: состав модулей по группам (типам), сколько модулей мастер добавил бы и стёр бы (will_delete — что мастер стёр бы в текущей записи) и подсказка, какими существующими инструментами MCP это воспроизвести (shield_rail_add, shield_module_add, shield_bus_add, shield_wire_add, shield_collector_add). " +
        "shield_id — id записи щитка (model.shields) или id предмета-щитка (items); цель — уникальная пара (ключ записи + id предмета): " +
        "неоднозначность/коллизия — отказ SHIELD_AMBIGUOUS до мастера. Настройки диалога задаются явно: " +
        "voltage/socket/counter (служебные модули, по умолчанию включены), type_build: uzo|diff (по умолчанию uzo), phase (по умолчанию 1 — единственная фаза, FAQ). " +
        "ЧЕРНОВИК, НЕ ЗАМЕНА РАСЧЁТА ЭЛЕКТРОПРОЕКТИРОВЩИКА: подбор автоматов/УЗО мастером нужно проверить по реальной нагрузке и нормам (скил remont-normy). ",
      {
        shield_id: z.string().min(1).describe("id записи щитка (model.shields) или id предмета-щитка (items)"),
        voltage: z.boolean().optional().describe("модуль контроля напряжения (по умолчанию как в диалоге редактора — включён)"),
        socket: z.boolean().optional().describe("модуль розетки щитка (по умолчанию как в диалоге редактора — включён)"),
        counter: z.boolean().optional().describe("модуль счётчика (по умолчанию как в диалоге редактора — включён)"),
        type_build: z.enum(["uzo", "diff"]).optional().describe("построение с УЗО по группам (uzo, по умолчанию) или дифавтоматами (diff)"),
        phase: z.string().max(8).optional().describe("фаза: 1 (по умолчанию, FAQ — только однофазная схема)"),
      },
      async (a) => {
        const ws = ctx.workspace();
        await proGate("shield_auto_build_preview");
        return withExportLock(ws, async () => {
          const res = await ws.shieldAutoBuild({
            shield_id: a["shield_id"] as string,
            voltage: a["voltage"] as boolean | undefined,
            socket: a["socket"] as boolean | undefined,
            counter: a["counter"] as boolean | undefined,
            type_build: a["type_build"] as "uzo" | "diff" | undefined,
            phase: a["phase"] as string | undefined,
          });
          return ok(res);
        });
      },
    ),

    project_import_plan: tool(
        "Импортировать планировку из файла .plan (JSON модели) вместо текущей. " +
        "path — путь ОТНОСИТЕЛЬНО корневого каталога plans (~/.remplanner-mcp/plans), как в project_export_plan; " +
        "абсолютный путь — только внутри plans; выход за корень (..), символические ссылки (в любом компоненте " +
        "пути, на файл и на сам корень plans), пути вида ~/…, файлы с несколькими жёсткими ссылками (nlink>1) " +
        "и расширение кроме .plan отклоняются. " +
        "Требует явного replace: true — операция затирает несохранённые правки. После импорта правки НЕ сохранены: project_save отдельно.",
      {
        path: z.string().min(1).describe(
          "путь к файлу (.plan) относительно каталога plans (~/.remplanner-mcp/plans), например kitchen.plan; " +
            "абсолютный — только внутри plans; .., ~/… и symlink запрещены",
        ),
        replace: z.literal(true).describe("подтверждение замены текущей планировки"),
      },
      async (args) => {
        // resolvePlanPath сам переводит ошибки ФС в понятные McpError (ревью 214)
        const resolved = resolvePlanPath(args["path"] as string);
        // ревью 214 №3 (TOCTOU): повторная проверка корня до чтения
        assertDirStillInside(resolved);
        // ревью 214 №8: в ошибках чтения показывается относительный путь целиком
        const model = readPlanFile(resolved.absolute, { display: resolved.relative });
        const ws = ctx.workspace();
        ws.apply("import_plan", (m) => {
          // ревью 66 №2: замена по общему реестру коллекций — новые сущности
          // (ригели, газ, границы, проёмы пола) не выпадают из импорта
          replaceEntityCollections(m, model);
          return true;
        });
        return ok({ imported: resolved.absolute, relative_path: resolved.relative, walls: Object.keys(ws.model.walls).length, hint: SCENARIO_HINT });
      },
    ),

    project_clear: tool(
      "Очистить текущую планировку (убрать все стены, проёмы и предметы) в рабочей копии. " +
        "Требует confirm: true. До project_save сервер не трогается; отменить можно undo.",
      {
        confirm: z.literal(true),
      },
      async (args) => {
        if (args["confirm"] !== true) throw new McpError("INVALID_ARGUMENT", "нужно confirm: true");
        const ws = ctx.workspace();
        ws.apply("clear", (m) => {
          // ревью 66 №2: очистка по общему реестру коллекций
          clearEntityCollections(m);
          return true;
        });
        return ok({ cleared: true, hint: SCENARIO_HINT });
      },
    ),

    floor_list: tool(
      "Этажи и планировки открытого проекта. На бесплатном тарифе этаж один; несколько этажей/планировок — PRO.",
      {},
      async () => {
        const ws = ctx.workspace();
        const floors = (ws.model["floors"] as unknown) ?? undefined;
        return ok({
          plan_id: ws.project!.planId,
          floors: Array.isArray(floors) ? floors : [{ floor_id: "1", plans: [ws.project!.planId] }],
          note: "несколько этажей — PRO (на бесплатном тарифе запись этажа отклоняется гейтом тарифа, см. src/server/pro.ts)",
        });
      },
    ),

    plan_list: tool(
      "Планировки (листы плана) открытого проекта: init (чертёж), create_walls, rooms, furniture, santeh — " +
        "это ЛИСТЫ ОТОБРАЖЕНИЯ (render_plan sheet=…), а не отдельные проекты.",
      {},
      async () => {
        const ws = ctx.workspace();
        const plans = (ws.model["plans"] as string[]) ?? ["init", "create_walls", "rooms", "furniture", "santeh"];
        return ok({ plans, note: "лист для render_plan: sheet=<имя>" });
      },
    ),

    undo: tool(
      "Отменить последние мутации рабочей копии (до 50 шагов). Работает до сохранения; после project_save история сбрасывается.",
      { steps: mmInt.optional().describe("сколько шагов (по умолчанию 1)") },
      async (args) => {
        const res = ctx.workspace().undo(typeof args["steps"] === "number" ? args["steps"] : 1);
        return ok({ ...res, ...ctx.workspace().historyInfo() });
      },
    ),

    redo: tool(
      "Повторить отменённые мутации рабочей копии.",
      { steps: mmInt.optional().describe("сколько шагов (по умолчанию 1)") },
      async (args) => {
        const res = ctx.workspace().redo(typeof args["steps"] === "number" ? args["steps"] : 1);
        return ok({ ...res, ...ctx.workspace().historyInfo() });
      },
    ),

    editor_status: tool(
      "Статус связки с редактором: версия сайта (global_version), совместимость адаптера, запущен ли headless-браузер, " +
        "dirty (есть несохранённые правки), save_id. При EDITOR_INCOMPATIBLE сайт обновился и адаптер надо сверить с новой версией.",
      {},
      async () => {
        const ws = ctx.workspaceOrNull;
        const editor = ws?.editorOrNull() ?? null;
        const compat = editor ? await editor.compatInfo() : null;
        return ok({
          mode: ctx.mode,
          editor_running: editor !== null,
          dirty: ws?.project?.dirty ?? null,
          save_id: ws?.project?.saveId ?? null,
          object_id: ws?.project?.objectId ?? null,
          global_version: compat?.global_version ?? null,
          bundles: compat?.bundles?.slice(0, 10) ?? [],
          compatible: compat ? Object.values(compat.present).every(Boolean) : null,
        });
      },
    ),
  };
}
