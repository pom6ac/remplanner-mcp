// Варианты планировок (этап 468, P1 часть 1) — только чтение.
//
// Факты разведки (пробы 468-1/468-2, GET, логи .orca-reports/tmp/468-*.log):
//  1) GET /setup/api/planner/?object_id=&plan_id= отдаёт {object_id, plan_id,
//     floor_id, save_id, data, floors:{prev,next}, units, switches}. Поле
//     floors — этажи НИЖЕ/ВЫШЕ текущего (DATA_FLOORS в бандле — фон пола),
//     НЕ перечень вариантов текущего этажа.
//  2) Запрос несуществующего plan_id сервер МОЛЧА отдаёт пустую data при
//     ненулевом save_id — без явной ошибки. Поэтому привязка plan_id к
//     объекту проверяется отдельно (project_open, этап 468).
//  3) Перечень этажей/планировок редактор читает из СЕРВЕРНОЙ разметки
//     страницы /planner/ (#planner_subobjects, .planner_subobjects_listing_item
//     с data-floor_id/data-plan_id; бандл только читает эти узлы, ajax-загрузки
//     списка в бандле нет). Разметка списка не сверена байт-в-байт (лимит
//     живых прогонов 468 исчерпан): парсер возвращает complete:false, если
//     разметка не найдена, — вызывающий код обязан не выдавать пустой список
//     за доказанное отсутствие планировок.

import type { CompactModel } from "./model/compact.ts";
import { McpError } from "./errors.ts";

// ---------------------------------------------------------------- HTML листинг

/** Один вариант планировки из серверной разметки страницы /planner/. */
export type PlannerPagePlan = {
  /** id планировки (data-plan_id, числовая строка). */
  plan_id: string;
  /** id этажа (data-floor_id ближайшего этажа-родителя; null — не найден). */
  floor_id: string | null;
  /** Название планировки (текст узла; "" — не извлечён). */
  name: string;
  /** Активная планировка страницы (class содержит active). */
  active: boolean;
};

export type PlanListing = {
  plans: PlannerPagePlan[];
  /**
   * true — разметка списка найдена (есть #planner_subobjects и хотя бы один
   * элемент с data-plan_id). false — разметка не распознана: список НЕ
   * доказывает отсутствие планировок, только «нет данных».
   */
  complete: boolean;
};

const ATTR = (tag: string, name: string): string | null => {
  const m = new RegExp(`\\b${name}="([^"]*)"`, "i").exec(tag);
  return m?.[1] !== undefined ? m[1] : null;
};

const stripTags = (s: string): string => s.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();

/**
 * Разобрать серверный перечень этажей/планировок из HTML страницы /planner/.
 * Элемент списка — тег с классом planner_subobjects_listing_item; у плана —
 * атрибут data-plan_id, у этажа — data-floor_id (этаж может быть родителем).
 * Текст элемента — название; class active — активная планировка.
 */
export function parsePlanListing(html: string): PlanListing {
  if (!/planner_subobjects/i.test(html)) return { plans: [], complete: false };
  const plans: PlannerPagePlan[] = [];
  // последовательный проход: последний встреченный data-floor_id — этаж-родитель
  let lastFloor: string | null = null;
  const tagRe = /<[^>]+>/g;
  let match: RegExpExecArray | null;
  while ((match = tagRe.exec(html)) !== null) {
    const tag = match[0];
    const floorId = ATTR(tag, "data-floor_id");
    if (floorId !== null) lastFloor = floorId;
    if (!/planner_subobjects_listing_item/i.test(tag)) continue;
    const planId = ATTR(tag, "data-plan_id");
    if (planId === null || !/^\d+$/.test(planId)) continue;
    const cls = ATTR(tag, "class") ?? "";
    // текст узла — до закрывающего </a> или </li>/<div> глубже не разбираем:
    // берём фрагмент до ближайшего </a>, иначе до следующего тега элемента списка
    const rest = html.slice(match.index + tag.length, match.index + tag.length + 2000);
    const closeA = /<\/a>/i.exec(rest);
    const text = stripTags(closeA ? rest.slice(0, closeA.index) : rest.slice(0, 200));
    plans.push({
      plan_id: planId,
      floor_id: ATTR(tag, "data-floor_id") ?? lastFloor,
      name: text,
      active: /\bactive\b/.test(cls),
    });
  }
  return { plans, complete: plans.length > 0 };
}

/** Проверка привязки: plan_id принадлежит объекту (по списку страницы). */
export function assertPlanInListing(listing: PlanListing, objectId: string, planId: string): void {
  if (!listing.complete) return; // список не распознан — проверка не доказывает ничего
  if (listing.plans.some((p) => p.plan_id === planId)) return;
  throw new McpError(
    "NOT_FOUND",
    `планировка ${planId} не входит в перечень планировок объекта ${objectId} ` +
      `(${listing.plans.map((p) => p.plan_id).join(", ") || "список пуст"}): сайт на такой plan_id отвечает пустой моделью без ошибки`,
    {
      hint: "вызовите variant_list для перечня планировок объекта",
      details: { object_id: objectId, plan_id: planId, plans: listing.plans.map((p) => p.plan_id) },
    },
  );
}

// ---------------------------------------------------------------- сравнение моделей

export type CompareCategory = "furniture" | "walls" | "water" | "electric" | "heating" | "light" | "other";

export const CATEGORY_GROUP: Record<CompareCategory, "furniture" | "structure"> = {
  furniture: "furniture",
  walls: "structure",
  water: "structure",
  electric: "structure",
  heating: "structure",
  light: "structure",
  other: "structure",
};

export const CATEGORY_LABEL: Record<CompareCategory, string> = {
  furniture: "мебель/перестановка",
  walls: "стены",
  water: "вода",
  electric: "электрика",
  heating: "отопление/климат",
  light: "свет",
  other: "прочее",
};

/** Сущность сравнения: обобщённая точка/линия с сигнатурой типа. */
type Entity = {
  /** Сигнатура типа: имя каталога / тип трубы / материал стены и т. п. */
  sig: string;
  /** Центр (мм). */
  x: number;
  y: number;
  /** Длина линии (мм; у точки 0). */
  len: number;
  /** Человекочитаемая подпись. */
  label: string;
  /** id сайта (если есть). */
  site_id: string | null;
};

type Bucket = { category: CompareCategory; entities: Entity[] };

const RE_SOCKET = /socket|switch|розетк|выключ/i;
const RE_WATER_POINT = /waterspot|water_|siphon|коллектор|water_column|drainage_column/;
const RE_ELEC_ITEM = /socket|switch|electric_shield|розетк|выключ|щит/i;
const RE_HEAT_ITEM = /radiator|boiler|warm|кондицион|conditioner|fan$|air_curtain|thermal/i;
const RE_LIGHT_ITEM = /chandelier|lamp|spot|sconce|track|light|led|люстр|светильник|бра|торшер/i;
const RE_APPLIANCE = /fridge|refrigerator|dishwasher|washing|oven|stove|cooktop|hood|холодильник|посудомойк|стиральн|духовк|плит|варочн|вытяжк/i;
const RE_GAS = /gas|газ/i;

/** Категория предмета по имени каталога (словарь имён, не норма). */
export function classifyItem(name: string): CompareCategory {
  if (RE_ELEC_ITEM.test(name)) return "electric";
  if (RE_WATER_POINT.test(name)) return "water";
  if (RE_HEAT_ITEM.test(name)) return "heating";
  if (RE_LIGHT_ITEM.test(name)) return "light";
  if (RE_APPLIANCE.test(name)) return "furniture";
  return "furniture";
}

const entityOfItem = (it: CompactModel["items"][number]): Entity => ({
  sig: it.name,
  x: it.x_mm,
  y: it.y_mm,
  len: 0,
  label: `предмет ${it.name}${it.site_id ? ` ${it.site_id}` : ""}`,
  site_id: it.site_id,
});

const entityOfWall = (w: CompactModel["walls"][number]): Entity => ({
  sig: `${w.material}/${w.thickness_mm}`,
  x: (w.from[0]! + w.to[0]!) / 2,
  y: (w.from[1]! + w.to[1]!) / 2,
  len: Math.hypot(w.to[0]! - w.from[0]!, w.to[1]! - w.from[1]!),
  label: `стена ${w.site_id} (${w.material}, ${w.thickness_mm} мм)${w.demount ? ", демонтаж" : ""}`,
  site_id: w.site_id,
});

const entityOfPipe = (p: CompactModel["pipes"][number]): Entity => ({
  sig: p.type,
  x: (p.from[0]! + p.to[0]!) / 2,
  y: (p.from[1]! + p.to[1]!) / 2,
  len: p.length_mm,
  label: `труба ${p.type} ${p.site_id}`,
  site_id: p.site_id,
});

const entityOfLine = (e: { site_id: string; type: string; from: [number, number]; to: [number, number]; length_mm: number }, what: string): Entity => ({
  sig: e.type,
  x: (e.from[0]! + e.to[0]!) / 2,
  y: (e.from[1]! + e.to[1]!) / 2,
  len: e.length_mm,
  label: `${what} ${e.type} ${e.site_id}`,
  site_id: e.site_id,
});

const entityOfGas = (g: CompactModel["gas_lines"][number]): Entity => ({
  sig: "gas_line",
  x: (g.from[0]! + g.to[0]!) / 2,
  y: (g.from[1]! + g.to[1]!) / 2,
  len: g.length_m * 1000,
  label: `газ ${g.site_id}`,
  site_id: g.site_id,
});

/** Сущности модели по категориям сравнения (мм). */
export function modelEntities(cm: CompactModel): Bucket[] {
  const buckets: Bucket[] = [
    { category: "furniture", entities: [] },
    { category: "walls", entities: [] },
    { category: "water", entities: [] },
    { category: "electric", entities: [] },
    { category: "heating", entities: [] },
    { category: "light", entities: [] },
    { category: "other", entities: [] },
  ];
  const by = (c: CompareCategory): Entity[] => buckets.find((b) => b.category === c)!.entities;
  for (const it of cm.items) by(classifyItem(it.name)).push(entityOfItem(it));
  // стены и их проёмы — отдельные сущности: добавление окна не меняет
  // сигнатуру оси стены, поэтому проёмы сравниваются самостоятельно
  for (const w of cm.walls) {
    by("walls").push(entityOfWall(w));
    const dx = w.to[0]! - w.from[0]!;
    const dy = w.to[1]! - w.from[1]!;
    const len = Math.hypot(dx, dy) || 1;
    const ux = dx / len;
    const uy = dy / len;
    for (const o of w.openings) {
      by("walls").push({
        sig: `opening:${o.type}`,
        x: w.from[0]! + ux * o.offset_mm + (ux * o.width_mm) / 2,
        y: w.from[1]! + uy * o.offset_mm + (uy * o.width_mm) / 2,
        len: o.width_mm,
        label: `проём ${o.type} на стене ${w.site_id}`,
        site_id: o.id,
      });
    }
  }
  for (const p of cm.pillars) by("walls").push({ sig: `pillar/${p.width_mm}x${p.depth_mm}`, x: p.x_mm, y: p.y_mm, len: 0, label: `колонна ${p.site_id}`, site_id: p.site_id });
  for (const p of cm.pipes) {
    if (p.type === "drainage_pipe" || p.type === "water_pipe" || p.type === "water_hot_pipe") by("water").push(entityOfPipe(p));
    else if (p.type === "warm_floor_pipe" || p.type === "heat_pipe_hot" || p.type === "heat_pipe_cold" || p.type === "conditioner_drainage" || p.type.startsWith("ventpipe")) by("heating").push(entityOfPipe(p));
    else by("other").push(entityOfPipe(p));
  }
  for (const g of cm.gas_lines) by("water").push(entityOfGas(g));
  for (const c of cm.cables) by("electric").push(entityOfLine(c as never, "кабель"));
  for (const c of cm.cables_socket) by("electric").push(entityOfLine(c as never, "кабель розеток"));
  for (const c of cm.cables_conditioner) by("heating").push(entityOfLine(c as never, "кабель кондиционера"));
  for (const c of cm.cables_warm_floor) by("heating").push(entityOfLine(c as never, "кабель тёплого пола"));
  // щитки и тёплые полы — по позиции связанного предмета/контура (0,0 — габаритная сигнатура)
  const itemPos = new Map(cm.items.map((it) => [it.site_id, { x: it.x_mm, y: it.y_mm }]));
  for (const s of cm.shields) {
    const pos = itemPos.get(s.item) ?? { x: 0, y: 0 };
    by("electric").push({ sig: `shield/${s.rails}x${s.length_rails_din}`, x: pos.x, y: pos.y, len: 0, label: `щиток ${s.site_id}`, site_id: s.site_id });
  }
  for (const w of cm.warm_floors) {
    // позиция контура в компактной модели не хранится — сигнатура type+площадь,
    // позиция (0,0): одинаковые контуры считаются неизменными, разное число/тип — добавление/удаление
    by("heating").push({ sig: `warm_floor:${w.type}:${Math.round(w.area_m2 * 100)}`, x: 0, y: 0, len: 0, label: `тёплый пол ${w.type} ${w.site_id} (${w.area_m2} м²)`, site_id: w.site_id });
  }
  for (const l of [...cm.led_strips, ...cm.stripes_light, ...cm.line_strips]) by("light").push(entityOfLine(l as never, "свет"));
  for (const r of cm.ceiling_rigels) by("other").push({ sig: "ceiling_rigel", x: (r.from[0]! + r.to[0]!) / 2, y: (r.from[1]! + r.to[1]!) / 2, len: Math.hypot(r.to[0]! - r.from[0]!, r.to[1]! - r.from[1]!), label: `потолочная закладная ${r.site_id}`, site_id: r.site_id });
  for (const z of cm.zone_delimiters) by("other").push({ sig: `zone_${z.type}`, x: (z.from[0]! + z.to[0]!) / 2, y: (z.from[1]! + z.to[1]!) / 2, len: z.length_mm, label: `разделитель зон ${z.type} ${z.site_id}`, site_id: z.site_id });
  for (const h of cm.level_holes) by("other").push({ sig: `hole_${h.type}`, x: h.x_mm, y: h.y_mm, len: 0, label: `проём пола ${h.site_id}`, site_id: h.site_id });
  return buckets;
}

export type DiffEntry = {
  name: string;
  site_id: string | null;
  x_mm: number;
  y_mm: number;
};

export type CompareCategoryDiff = {
  category: CompareCategory;
  group: "furniture" | "structure";
  label: string;
  unchanged: number;
  added: DiffEntry[];
  removed: DiffEntry[];
  moved: Array<{ from: DiffEntry; to: DiffEntry; distance_mm: number }>;
  /** Неоднозначное сопоставление — «нет данных» (по заданию 451 P1). */
  ambiguous: Array<{ a: DiffEntry | null; b: DiffEntry | null; reason: string }>;
};

export type VariantCompareReport = {
  read_only: true;
  units: { model: "mm"; report: "mm" };
  tolerance_mm: number;
  move_radius_mm: number;
  categories: CompareCategoryDiff[];
  summary: {
    diff_categories: CompareCategory[];
    groups: Array<"furniture" | "structure">;
    /** Есть неоднозначные сопоставления — вывод по ним «нет данных». */
    has_ambiguous: boolean;
    total_diffs: number;
  };
};

const toEntry = (e: Entity): DiffEntry => ({ name: e.label, site_id: e.site_id, x_mm: Math.round(e.x), y_mm: Math.round(e.y) });

/** Расстояние сущностей: точки — по центрам; линии — max(центры, Δдлины/2). */
const entityDist = (a: Entity, b: Entity): number => {
  const d = Math.hypot(a.x - b.x, a.y - b.y);
  return Math.max(d, Math.abs(a.len - b.len) / 2);
};

/**
 * Сопоставить два списка сущностей одной категории.
 * 1) совпадение позиции (≤ tolerance) — без изменений;
 * 2) перестановка: взаимно-ближайшие по сигнатуре в радиусе move_radius;
 *    связи не взаимные или равные расстояния — «нет данных»;
 * 3) остальное — добавлено/удалено.
 */
function matchEntities(aList: Entity[], bList: Entity[], tolerance: number, moveRadius: number): Omit<CompareCategoryDiff, "category" | "group" | "label"> {
  const usedA = new Set<number>();
  const usedB = new Set<number>();
  let unchanged = 0;
  const ambiguous: CompareCategoryDiff["ambiguous"] = [];
  // 1) совпадение позиции
  for (let i = 0; i < aList.length; i++) {
    const cands: number[] = [];
    for (let j = 0; j < bList.length; j++) {
      if (aList[i]!.sig !== bList[j]!.sig) continue;
      if (entityDist(aList[i]!, bList[j]!) <= tolerance) cands.push(j);
    }
    if (cands.length === 1 && !usedB.has(cands[0]!)) {
      usedA.add(i);
      usedB.add(cands[0]!);
      unchanged++;
    } else if (cands.length > 1) {
      usedA.add(i);
      for (const j of cands) usedB.add(j);
      ambiguous.push({ a: toEntry(aList[i]!), b: null, reason: `несколько кандидатов той же сигнатуры в радиусе ${tolerance} мм (${cands.length}) — сопоставление неоднозначно` });
    }
  }
  // 2) перестановки: взаимно-ближайшие в радиусе move_radius
  const moved: CompareCategoryDiff["moved"] = [];
  const restA = aList.map((e, i) => ({ e, i })).filter(({ i }) => !usedA.has(i));
  const restB = bList.map((e, j) => ({ e, j })).filter(({ j }) => !usedB.has(j));
  const nearestB = new Map<number, { j: number; d: number; tie: boolean }>();
  const nearestA = new Map<number, { i: number; d: number; tie: boolean }>();
  for (const { e: ea, i } of restA) {
    let best: { j: number; d: number; tie: boolean } | null = null;
    for (const { e: eb, j } of restB) {
      if (ea.sig !== eb.sig) continue;
      const d = entityDist(ea, eb);
      if (d > moveRadius) continue;
      if (!best || d < best.d) best = { j, d, tie: false };
      else if (d === best.d) best.tie = true;
    }
    if (best) nearestB.set(i, best);
  }
  for (const { e: eb, j } of restB) {
    let best: { i: number; d: number; tie: boolean } | null = null;
    for (const { e: ea, i } of restA) {
      if (ea.sig !== eb.sig) continue;
      const d = entityDist(ea, eb);
      if (d > moveRadius) continue;
      if (!best || d < best.d) best = { i, d, tie: false };
      else if (d === best.d) best.tie = true;
    }
    if (best) nearestA.set(j, best);
  }
  for (const { e: ea, i } of restA) {
    const nb = nearestB.get(i);
    if (!nb || nb.tie) continue;
    const na = nearestA.get(nb.j);
    if (!na || na.tie || na.i !== i) continue; // связь не взаимная — неоднозначно
    usedA.add(i);
    usedB.add(nb.j);
    moved.push({ from: toEntry(ea), to: toEntry(restB.find(({ j }) => j === nb.j)!.e), distance_mm: Math.round(nb.d) });
  }
  // 3) добавлено/удалено; непарные из rest с соседями в радиусе, но без взаимности — «нет данных»
  const added: DiffEntry[] = [];
  const removed: DiffEntry[] = [];
  for (const { e: eb, j } of restB) {
    if (usedB.has(j)) continue;
    const na = nearestA.get(j);
    if (na && !na.tie && nearestB.get(na.i) !== undefined) {
      // кандидат был, но взаимность не сложилась — неоднозначность, не «добавлено»
      ambiguous.push({ a: null, b: toEntry(eb), reason: "кандидат той же сигнатуры есть, взаимно-ближайшее сопоставление не сложилось — «нет данных»" });
      usedB.add(j);
      usedA.add(na.i);
      continue;
    }
    added.push(toEntry(eb));
  }
  for (const { e: ea, i } of restA) {
    if (usedA.has(i)) continue;
    const nb = nearestB.get(i);
    if (nb && !nb.tie) {
      ambiguous.push({ a: toEntry(ea), b: null, reason: "кандидат той же сигнатуры есть, взаимно-ближайшее сопоставление не сложилось — «нет данных»" });
      continue;
    }
    removed.push(toEntry(ea));
  }
  return { unchanged, added, removed, moved, ambiguous };
}

/**
 * Сравнить две компактные модели (варианты планировки) без записи.
 * Сопоставление — по типу и геометрии с допуском; совпадение id не является
 * основанием сопоставления (поведение штатного копирования не сверялось).
 */
export function compareCompactModels(a: CompactModel, b: CompactModel, options: { tolerance_mm: number }): VariantCompareReport {
  if (!(options.tolerance_mm > 0)) {
    throw new McpError("INVALID_ARGUMENT", "tolerance_mm должен быть положительным числом (мм)");
  }
  const moveRadius = options.tolerance_mm * 10;
  const bucketsA = modelEntities(a);
  const bucketsB = modelEntities(b);
  const categories: CompareCategoryDiff[] = [];
  for (const bucketA of bucketsA) {
    const bucketB = bucketsB.find((x) => x.category === bucketA.category)!;
    const res = matchEntities(bucketA.entities, bucketB.entities, options.tolerance_mm, moveRadius);
    categories.push({
      category: bucketA.category,
      group: CATEGORY_GROUP[bucketA.category],
      label: CATEGORY_LABEL[bucketA.category],
      ...res,
    });
  }
  const diffCategories = categories.filter((c) => c.added.length + c.removed.length + c.moved.length + c.ambiguous.length > 0).map((c) => c.category);
  const total = categories.reduce((s, c) => s + c.added.length + c.removed.length + c.moved.length + c.ambiguous.length, 0);
  const groups = [...new Set(diffCategories.map((c) => CATEGORY_GROUP[c]))];
  return {
    read_only: true,
    units: { model: "mm", report: "mm" },
    tolerance_mm: options.tolerance_mm,
    move_radius_mm: moveRadius,
    categories,
    summary: {
      diff_categories: diffCategories,
      groups,
      has_ambiguous: categories.some((c) => c.ambiguous.length > 0),
      total_diffs: total,
    },
  };
}
