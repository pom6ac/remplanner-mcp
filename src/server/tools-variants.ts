// Инструменты вариантов планировок и межлистовой координации (этап 468, P1).
// variant_list / variant_compare — чтение по HTTP (GET); coordination_check —
// чистая офлайн-функция. Создание/копирование вариантов НЕ реализовано
// (задание 451 P1: сначала штатное поведение копирования, потом отдельное
// разрешение владельца).
import { z } from "zod";
import { ok, tool } from "./toolkit.ts";
import type { ServerContext } from "./context.ts";
import { McpError } from "../errors.ts";
import { parseModelImport } from "../model/import-schema.ts";
import { toModel } from "../model/canonical.ts";
import { compactModel, type CompactModel } from "../model/compact.ts";
import {
  parsePlanListing, assertPlanInListing, compareCompactModels,
  type PlanListing, type VariantCompareReport,
} from "../variants.ts";
import { coordinationCheck, type CoordinationProfile, type CoordinationReport } from "../audit/coordination.ts";

const NUMERIC_ID = /^\d+$/;
const objectIdSchema = z.string().regex(NUMERIC_ID, "object_id — числовой id проекта");
const planIdSchema = z.string().regex(NUMERIC_ID, "plan_id — числовой id планировки");

/** object_id: аргумент или открытый проект. */
function targetObjectId(ctx: ServerContext, arg: unknown): string {
  if (typeof arg === "string" && arg !== "") {
    if (!NUMERIC_ID.test(arg)) throw new McpError("INVALID_ARGUMENT", "object_id — числовой id проекта");
    return arg;
  }
  const ws = ctx.workspaceOrNull;
  if (!ws?.project) throw new McpError("INVALID_ARGUMENT", "укажите object_id (проект не открыт)");
  return ws.project.objectId;
}

export function variantTools(ctx: ServerContext): Record<string, import("./toolkit.ts").ToolDefLike> {
  const session = (): ReturnType<ServerContext["session"]> => ctx.session();

  /** Перечень планировок объекта: страница /planner/ (GET) → parsePlanListing. */
  const listingOf = async (objectId: string): Promise<{ listing: PlanListing; html_bytes: number }> => {
    const html = await ctx.plannerPage(session(), objectId);
    return { listing: parsePlanListing(html), html_bytes: html.length };
  };

  /**
   * Компактная модель планировки по GET (только чтение).
   * Различение случаев (ревью 469 №4, 473 №4):
   *  - подтверждённый перечнем пустой вариант (новая/очищенная модель) —
   *    валидная пустая модель, открывается без ошибки; подтверждение —
   *    ПО КАЖДУЮ запрошенную планировку: строка перечня с этим plan_id
   *    (перечень частичный строки не отменяет — ревью 473 №4);
   *  - пустой ответ БЕЗ подтверждения — недостаток данных (NOT_FOUND):
   *    сайт молча отдаёт пустую data на неверный plan_id (проба 468-1);
   *  - непустая модель БЕЗ echo plan_id и без подтверждения перечнем —
   *    тоже NOT_FOUND (привязка не доказана; ревью 473 №4);
   *  - несовпадение пары id в ответе с запрошенной — NOT_FOUND.
   *  Причины различимы в details.reason (ревью 473 №4).
   */
  const compactOf = async (objectId: string, planId: string, opts: { confirmed?: boolean } = {}): Promise<{ compact: CompactModel; raw: Record<string, unknown> }> => {
    const loaded = await ctx.loadPlanModel(session(), objectId, planId);
    if (loaded.object_id !== objectId || (loaded.plan_id !== "" && loaded.plan_id !== planId)) {
      throw new McpError(
        "NOT_FOUND",
        `сервер вернул пару object/plan ${loaded.object_id}/${loaded.plan_id} вместо запрошенной ${objectId}/${planId} — привязка plan_id не подтверждена`,
        { details: { reason: "plan_pair_mismatch", object_id: objectId, plan_id: planId, returned_plan_id: loaded.plan_id } },
      );
    }
    if (loaded.data_empty) {
      if (opts.confirmed) {
        // подтверждённый пустой вариант: новая или очищенная модель (workspace.ts)
        return { compact: compactModel(toModel({})), raw: {} };
      }
      throw new McpError(
        "NOT_FOUND",
        `планировка ${planId} объекта ${objectId} вернулась пустой (save_id ${loaded.save_id}), привязка plan_id не подтверждена перечнем — сайт молча отдаёт пустую модель на неверный plan_id; проверьте variant_list`,
        { details: { reason: "empty_unconfirmed", object_id: objectId, plan_id: loaded.plan_id, save_id: loaded.save_id } },
      );
    }
    if (loaded.plan_id === "" && !opts.confirmed) {
      // положительное свидетельство привязки отсутствует: нет echo plan_id и
      // нет строки перечня (ревью 473 №4)
      throw new McpError(
        "NOT_FOUND",
        `сервер не вернул plan_id для запрошенной планировки ${planId} объекта ${objectId}, привязка не подтверждена перечнем — сравнение чужой модели недопустимо; проверьте variant_list`,
        { details: { reason: "no_echo_unconfirmed", object_id: objectId, plan_id: planId } },
      );
    }
    // штатная нормализация коллекций (ревью 469 №8): модель без опущенных
    // коллекций старого фонда не роняет компактизацию
    const model = toModel(parseModelImport(loaded.model) as never);
    return { compact: compactModel(model), raw: loaded.model };
  };

  return {
    variant_list: tool(
      "Перечислить планировки (варианты) проекта — ОТДЕЛЬНО от plan_list (листы отображения). " +
        "Источник: серверная разметка страницы /planner/ (GET, только чтение). Возвращает id, этаж, имя и признак " +
        "активной планировки. Только чтение: создание/копирование/удаление вариантов инструментом не поддерживается. " +
        "Если разметка списка не распознана (complete: false), возвращается «нет данных», а не пустой список. " +
        "На бесплатном тарифе планировка одна (несколько — PRO); у анонимных проектов перечисление может быть недоступно.",
      {
        object_id: objectIdSchema.optional().describe("id проекта (по умолчанию — открытый проект)"),
      },
      async (args) => {
        const objectId = targetObjectId(ctx, args["object_id"]);
        const { listing, html_bytes } = await listingOf(objectId);
        return ok({
          object_id: objectId,
          plans: listing.plans,
          complete: listing.complete,
          partial: listing.partial,
          source: "planner_html (GET /planner/, только чтение)",
          note: listing.complete
            ? "plan_id планировки — второй аргумент project_open; plan_list перечисляет листы отображения, не варианты"
            : listing.partial
              ? "элементы перечня найдены вне распознанного контейнера — перечень ЧАСТИЧНЫЙ («нет данных»), не доказательство отсутствия вариантов"
              : "перечень планировок в разметке страницы не распознан — это «нет данных», а не доказательство отсутствия вариантов",
          ...(listing.complete ? {} : { html_bytes }),
        });
      },
      { readOnlyHint: true, openWorldHint: true },
    ),

    variant_compare: tool(
      "Сравнить две планировки (варианты) проекта БЕЗ записи: обе модели читаются GET, классификация отличий — " +
        "офлайн: «мебель/перестановка» (items) и «стены/вода/электрика/отопление/свет» (структурные сущности модели). " +
        "Сопоставление предметов — по типу (имени каталога/сигнатуре) и геометрии с допуском tolerance_mm, не только по id " +
        "(поведение штатного копирования id не сверялось); неоднозначное сопоставление — в ambiguous («нет данных»). " +
        "Перестановка ищется в радиусе 10×допуска; дальше — удаление+добавление. Только чтение: модель и сайт не меняются. " +
        "Создание/копирование вариантов инструментом не поддерживается.",
      {
        plan_a: planIdSchema.describe("id первой планировки (variant_list)"),
        plan_b: planIdSchema.describe("id второй планировки"),
        object_id: objectIdSchema.optional().describe("id проекта (по умолчанию — открытый проект)"),
        tolerance_mm: z.number().positive().describe("допуск сопоставления геометрии, мм (технический допуск сопоставления, не норматив)"),
      },
      async (args) => {
        const objectId = targetObjectId(ctx, args["object_id"]);
        const planA = args["plan_a"] as string;
        const planB = args["plan_b"] as string;
        if (planA === planB) throw new McpError("INVALID_ARGUMENT", "plan_a и plan_b совпадают — сравнивать нечего");
        // привязка plan_id к объекту: страница /planner/ отдаёт перечень; несовпадение — явная ошибка
        const { listing } = await listingOf(objectId);
        assertPlanInListing(listing, objectId, planA);
        assertPlanInListing(listing, objectId, planB);
        // подтверждение привязки — ПО КАЖДЫЙ id по строке перечня (ревью 473 №4):
        // частичный перечень не отменяет подтверждение найденной строкой
        const confirmed = (planId: string): boolean => listing.plans.some((p) => p.plan_id === planId);
        // подтверждённые перечнем варианты: пустая модель валидна (№4 ревью 469)
        const [a, b] = await Promise.all([
          compactOf(objectId, planA, { confirmed: confirmed(planA) }),
          compactOf(objectId, planB, { confirmed: confirmed(planB) }),
        ]);
        const report: VariantCompareReport = compareCompactModels(a.compact, b.compact, {
          tolerance_mm: args["tolerance_mm"] as number,
          raw_a: a.raw,
          raw_b: b.raw,
        });
        return ok({ ...report, object_id: objectId, plan_a: planA, plan_b: planB });
      },
      { readOnlyHint: true, openWorldHint: true },
    ),

    coordination_check: tool(
      "Межлистовая координация (только чтение, офлайн): техника ↔ розетка/вода/слив; мебель ↔ розетки, выключатели, люки; " +
        "свет ↔ потолочные закладные и высоты; климат (кондиционеры) ↔ дренаж/питание/доступ к сервису; чистовые уровни ↔ " +
        "перепады через дверные пороги (по survey finish_floor_level). Пересечение на виде сверху — «ручная сверка в разрезе» " +
        "(unknown, section manual), не доказанная 3D-коллизия. Статусы pass/conflict/unknown/not_applicable; пороги — ТОЛЬКО " +
        "из профиля (мм): порог не задан — unknown с запросом. Модель не меняет, на сайт не ходит. Нормы и модель статусов — " +
        "ресурс remplanner://skills/remont-normy/SKILL.md.",
      {
        model: z.looseObject({}).describe("Сырая модель редактора (см), как в .plan / project_export_plan, или конверт {model: …}"),
        profile: z.looseObject({}).describe("CoordinationProfile: {id, label?, appliance?: {socket_radius_mm, water_radius_mm, drain_radius_mm}, furniture?: {overlap_margin_mm}, climate?: {socket_radius_mm, drain_radius_mm}, floor_levels?: {max_diff_mm}} — пороги в мм, только явные"),
        survey: z.looseObject({}).optional().describe("SurveyRecord (как у audit_layout) — нужен только для проверок чистовых уровней (finish_floor_level)"),
      },
      async (args) => {
        const report: CoordinationReport = coordinationCheck({
          model: args["model"],
          profile: args["profile"] as CoordinationProfile,
          ...(args["survey"] !== undefined ? { survey: args["survey"] } : {}),
        });
        return ok(report);
      },
      { readOnlyHint: true, openWorldHint: false },
    ),
  };
}
