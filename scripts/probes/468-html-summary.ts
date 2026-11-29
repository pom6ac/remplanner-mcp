// Белый список вывода проб этапов 468/471 (ревью 469 №1, blocker):
// наружу (stdout и лог-файл) идут ТОЛЬКО разрешённые поля и агрегаты —
// никаких сырых тегов, фрагментов страниц и тел ответов. В странице /planner/
// встречается ключ сессии (data-authkey у body) — он не входит в белый список
// и не может попасть в вывод. Оба канала (stdout и файл) пишут одни и те же
// строки, сформированные здесь, — тест с контрольным секретом проверяет их обе.
import { parsePlanListing } from "../../src/variants.ts";

export type PlannerHtmlSummary = {
  /** Разметка списка распознана полностью (контейнер + элементы внутри). */
  listing_complete: boolean;
  /** Перечень частичный: элементы вне контейнера (или контейнер не найден). */
  listing_partial: boolean;
  /** Элементов списка внутри контейнера. */
  listing_items: number;
  /** Элементов с классом item вне распознанного контейнера (совпадения класса). */
  listing_class_hits_outside: number;
  /** Различных data-plan_id у элементов списка. */
  distinct_plan_ids: number;
  /** Различных data-floor_id у элементов списка. */
  distinct_floor_ids: number;
  /** Элементов с классом active. */
  active_items: number;
  /** У body страницы есть атрибут data-plan_id. */
  body_has_plan_id: boolean;
  /** Контейнер #planner_subobjects найден — флаг из распознавания контейнера
   *  (ревью 473: не выводится из complete/partial). */
  container_found: boolean;
};

/** ID наружу — только числовая строка (ревью 473 №1): нечисловое значение —
 *  маска, сам текст наружу не идёт. */
export function maskId(value: unknown): string {
  const s = String(value ?? "");
  return /^\d+$/.test(s) ? s : "<не-числовой>";
}

/** Агрегаты страницы /planner/ по белому списку: только счётчики и признаки. */
export function summarizePlannerHtml(html: string): PlannerHtmlSummary {
  const listing = parsePlanListing(html);
  // совпадения класса списка по всей странице — диагностика полноты контейнера
  const classHits = html.match(/planner_subobjects_listing_item/g);
  const bodyTag = /<body\b[^>]*>/i.exec(html)?.[0] ?? "";
  return {
    listing_complete: listing.complete,
    listing_partial: listing.partial,
    listing_items: listing.plans.length,
    listing_class_hits_outside: listing.partial ? Math.max(0, (classHits?.length ?? 0) - listing.plans.length) : 0,
    distinct_plan_ids: new Set(listing.plans.map((p) => p.plan_id)).size,
    distinct_floor_ids: new Set(listing.plans.map((p) => p.floor_id ?? "")).size,
    active_items: listing.plans.filter((p) => p.active).length,
    body_has_plan_id: /\bdata-plan_id\s*=/.test(bodyTag),
    container_found: listing.container_found,
  };
}

/** Строки для вывода (stdout и лог — один и тот же белый список). */
export function formatPlannerHtmlSummary(s: PlannerHtmlSummary): string[] {
  return [
    `planner html summary: container_found=${s.container_found} complete=${s.listing_complete} partial=${s.listing_partial}`,
    `listing: items=${s.listing_items} distinct_plan_ids=${s.distinct_plan_ids} distinct_floor_ids=${s.distinct_floor_ids} active=${s.active_items} class_hits_outside=${s.listing_class_hits_outside}`,
    `body: has_plan_id=${s.body_has_plan_id}`,
  ];
}
