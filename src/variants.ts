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
   * true — разметка списка распознана ПОЛНОСТЬЮ: найден контейнер
   * #planner_subobjects и все элементы списка лежат внутри него. false —
   * разметка не распознана или распознана частично: список НЕ доказывает
   * отсутствие планировок, только «нет данных» (partial — найдены строки,
   * но контейнер не подтверждён).
   */
  complete: boolean;
  /** Найдены элементы списка, но контейнер #planner_subobjects не подтверждён —
   *  перечень частичный (ревью 469 №2): вызывающий код предупреждает. */
  partial: boolean;
  /** Контейнер #planner_subobjects найден (флаг вычисляется при распознавании
   *  контейнера, ревью 473: счётчик не выводится из complete/partial). */
  container_found: boolean;
};

/** Атрибут тега: значение атрибута из разобранного тега (ревью 469 №2). */
const ATTR = (tag: HtmlTag, name: string): string | null => tag.attrs.get(name) ?? null;

const stripTags = (s: string): string => s.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();

/** Разобранный тег HTML (ревью 473 №2): границы атрибутов учитываются —
 *  символ ">" внутри значения атрибута (title="x > y") не завершает тег. */
type HtmlTag = {
  /** Имя тега в нижнем регистре. */
  name: string;
  /** Закрывающий тег (включая самозакрытый `<tag … />`). */
  closing: boolean;
  /** Самозакрытый тег — в баланс одноимённых тегов не входит. */
  selfClosing: boolean;
  /** Атрибуты: имя (нижний регистр) → значение (в кавычках или без). */
  attrs: Map<string, string>;
  /** Индекс символа "<" и индекс ПОСЛЕ ">" в исходной строке. */
  start: number;
  end: number;
};

function parseTagAt(html: string, start: number): HtmlTag | null {
  let i = start + 1;
  let closing = false;
  if (html[i] === "/") {
    closing = true;
    i++;
  }
  const nameMatch = /^[a-zA-Z][a-zA-Z0-9-]*/.exec(html.slice(i, i + 64));
  if (!nameMatch) return null;
  const name = nameMatch[0]!.toLowerCase();
  i += nameMatch[0]!.length;
  const attrs = new Map<string, string>();
  let selfClosing = false;
  while (i < html.length) {
    while (i < html.length && /\s/.test(html[i]!)) i++;
    const ch = html[i];
    if (ch === undefined) return null;
    if (ch === ">") return { name, closing, selfClosing, attrs, start, end: i + 1 };
    if (ch === "/" ) {
      if (html[i + 1] === ">") return { name, closing: true, selfClosing: true, attrs, start, end: i + 2 };
      i++;
      continue;
    }
    // имя атрибута
    const am = /^[^\s=/>]+/.exec(html.slice(i));
    if (!am) {
      i++;
      continue;
    }
    const attrName = am[0]!.toLowerCase();
    i += am[0]!.length;
    while (i < html.length && /\s/.test(html[i]!)) i++;
    if (html[i] !== "=") {
      attrs.set(attrName, "");
      continue;
    }
    i++;
    while (i < html.length && /\s/.test(html[i]!)) i++;
    const q = html[i];
    if (q === '"' || q === "'") {
      const endQ = html.indexOf(q, i + 1);
      attrs.set(attrName, endQ === -1 ? html.slice(i + 1) : html.slice(i + 1, endQ));
      i = endQ === -1 ? html.length : endQ + 1;
    } else {
      const vm = /^[^\s>]+/.exec(html.slice(i));
      attrs.set(attrName, vm ? vm[0]! : "");
      i += vm ? vm[0]!.length : 0;
    }
  }
  return null; // тег не закрыт до конца документа — не тег
}

/**
 * Теги, содержимое которых НЕ разбирается (ревью 477 major №4): у script/style
 * содержимое — текст, а не разметка; содержимое template инертно (в DOM
 * документа как элементы списка не попадает). Строка плана внутри inline
 * script/template не является действительным элементом перечня.
 */
const INERT_TAGS = new Set(["script", "style", "template"]);

/** Последовательный разбор всех тегов документа (кавычки в атрибутах учтены;
 *  содержимое script/style/template пропускается без разбора — ревью 477 №4). */
function scanTags(html: string): HtmlTag[] {
  const tags: HtmlTag[] = [];
  let i = html.indexOf("<");
  while (i !== -1) {
    if (html.startsWith("<!--", i)) {
      const end = html.indexOf("-->", i + 4);
      i = end === -1 ? html.indexOf("<", html.length) : html.indexOf("<", end + 3);
      continue;
    }
    const tag = parseTagAt(html, i);
    if (tag !== null) {
      tags.push(tag);
      // инертное содержимое: перескочить до закрывающего тега, внутренние
      // "<" не разбирать (строка плана в inline script — не элемент списка)
      if (!tag.closing && !tag.selfClosing && INERT_TAGS.has(tag.name)) {
        const closeRe = new RegExp(`</${tag.name}\\s*>`, "i");
        const rest = closeRe.exec(html.slice(tag.end));
        i = rest !== null && rest.index !== undefined ? html.indexOf("<", tag.end + rest.index) : html.indexOf("<", html.length);
        continue;
      }
      i = html.indexOf("<", tag.end);
    } else {
      i = html.indexOf("<", i + 1);
    }
  }
  return tags;
}

/** Диапазон контейнера #planner_subobjects: null — не найден; closed:false —
 *  закрывающий тег не найден (обрезанная страница → complete:false, ревью 473 №2). */
function findContainer(html: string, tags: HtmlTag[]): { from: number; to: number; closed: boolean } | null {
  const openIdx = tags.findIndex((t) => !t.closing && !t.selfClosing && t.attrs.get("id") === "planner_subobjects");
  if (openIdx === -1) return null;
  const open = tags[openIdx]!;
  let depth = 1;
  for (let k = openIdx + 1; k < tags.length; k++) {
    const t = tags[k]!;
    if (t.name !== open.name || t.selfClosing) continue;
    depth += t.closing ? -1 : 1;
    if (depth === 0) return { from: open.end, to: t.start, closed: true };
  }
  // закрывающий тег не найден (обрезанная страница) — контейнер неполный
  return { from: open.end, to: html.length, closed: false };
}

/**
 * Разобрать серверный перечень этажей/планировок из HTML страницы /planner/.
 * Элемент списка — тег с ТОЧНЫМ токеном класса planner_subobjects_listing_item
 * (ревью 473 №2: подстрока в другом классе или в значении атрибута — не элемент);
 * у плана — атрибут data-plan_id, у этажа — data-floor_id (этаж может быть
 * родителем). Текст элемента — название; токен active в class — активная
 * планировка. Разбор ограничен контейнером #planner_subobjects (ревью 469 №2):
 * совпадение класса вне контейнера не считается элементом списка; элементы вне
 * контейнера (или без контейнера) возвращаются как частичные (partial).
 * Обрезанный контейнер (нет закрывающего тега) — complete:false (ревью 473 №2).
 * Содержимое script/style/template не разбирается (ревью 477 №4): строка плана
 * в inline script или инертном шаблоне — не действительный элемент DOM.
 */
export function parsePlanListing(html: string): PlanListing {
  const tags = scanTags(html);
  const container = findContainer(html, tags);
  const plans: PlannerPagePlan[] = [];
  let outside = 0;
  // последовательный проход: последний встреченный data-floor_id — этаж-родитель
  let lastFloor: string | null = null;
  for (const tag of tags) {
    const inContainer = container !== null && tag.start >= container.from && tag.start < container.to;
    const cls = tag.attrs.get("class") ?? "";
    const floorId = ATTR(tag, "data-floor_id");
    if (!cls.split(/\s+/).includes("planner_subobjects_listing_item")) {
      if (inContainer && !tag.closing && floorId !== null) lastFloor = floorId;
      continue;
    }
    if (!inContainer) {
      // класс совпал вне контейнера — не элемент списка; сами данные не собираем
      outside++;
      continue;
    }
    const planId = ATTR(tag, "data-plan_id");
    if (planId === null || !/^\d+$/.test(planId)) continue;
    // текст узла — до закрывающего </a> или </li>/<div> глубже не разбираем:
    // берём фрагмент до ближайшего </a>, иначе до следующего тега элемента списка
    const rest = html.slice(tag.end, tag.end + 2000);
    const closeA = /<\/a>/i.exec(rest);
    const text = stripTags(closeA ? rest.slice(0, closeA.index) : rest.slice(0, 200));
    if (floorId !== null) lastFloor = floorId;
    plans.push({
      plan_id: planId,
      floor_id: floorId ?? lastFloor,
      name: text,
      active: cls.split(/\s+/).includes("active"),
    });
  }
  if (container === null) {
    return { plans: [], complete: false, partial: outside > 0, container_found: false };
  }
  // полнота: контейнер закрыт, элементы только внутри него (ревью 473 №2 —
  // обрезанный контейнер полноту не доказывает)
  const complete = container.closed && plans.length > 0 && outside === 0;
  return {
    plans,
    complete,
    partial: !complete && (plans.length > 0 || outside > 0),
    container_found: true,
  };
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
  /** Концы отрезка (мм) — у линейных сущностей (ревью 469 №6): поворот вокруг
   *  центра меняет концы, но не центр и не длину. */
  ends?: { a: [number, number]; b: [number, number] };
  /** Полный маршрут трассы (мм) — у кабелей (ревью 473 №5): перенос внутренней
   *  вершины меняет маршрут при прежних концах; иное число вершин — иная трасса. */
  path?: Array<{ x: number; y: number }>;
  /** Позиция не разрешилась (ревью 469 №5): сопоставлению не подлежит, «нет данных». */
  unresolved?: boolean;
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

/** Угол для сигнатуры: нормализация mod 360 (0 и 360 — один угол). */
const normAngle = (deg: number): number => Math.round(((deg % 360) + 360) % 360);

// Сигнатура предмета включает угол и габариты (ревью 469 №6): поворот или
// смена габарита — изменение, а не «без изменений» по центру. Высота —
// тоже габарит (ревью 473 №6): смена высоты шкафа не «без изменений».
const itemSig = (it: CompactModel["items"][number]): string =>
  `${it.name}:${normAngle(it.angle_deg)}:${Math.round(it.width_mm)}x${Math.round(it.depth_mm)}x${Math.round(it.height_mm)}`;

const entityOfItem = (it: CompactModel["items"][number]): Entity => ({
  sig: itemSig(it),
  x: it.x_mm,
  y: it.y_mm,
  len: 0,
  label: `предмет ${it.name}${it.site_id ? ` ${it.site_id}` : ""}`,
  site_id: it.site_id,
});

// Демонтаж стены — часть сигнатуры (ревью 469 №6): демонтаж не «без изменений».
const entityOfWall = (w: CompactModel["walls"][number]): Entity => ({
  sig: `${w.demount ? "demolished:" : ""}${w.material}/${w.thickness_mm}`,
  x: (w.from[0]! + w.to[0]!) / 2,
  y: (w.from[1]! + w.to[1]!) / 2,
  len: Math.hypot(w.to[0]! - w.from[0]!, w.to[1]! - w.from[1]!),
  label: `стена ${w.site_id} (${w.material}, ${w.thickness_mm} мм)${w.demount ? ", демонтаж" : ""}`,
  site_id: w.site_id,
  ends: { a: [w.from[0]!, w.from[1]!], b: [w.to[0]!, w.to[1]!] },
});

const entityOfPipe = (p: CompactModel["pipes"][number]): Entity => ({
  sig: p.type,
  x: (p.from[0]! + p.to[0]!) / 2,
  y: (p.from[1]! + p.to[1]!) / 2,
  len: p.length_mm,
  label: `труба ${p.type} ${p.site_id}`,
  site_id: p.site_id,
  ends: { a: [p.from[0]!, p.from[1]!], b: [p.to[0]!, p.to[1]!] },
});

const entityOfLine = (
  e: { site_id: string; type: string; from: [number, number]; to: [number, number]; length_mm: number },
  what: string,
): Entity => ({
  sig: e.type,
  x: (e.from[0]! + e.to[0]!) / 2,
  y: (e.from[1]! + e.to[1]!) / 2,
  len: e.length_mm,
  label: `${what} ${e.type} ${e.site_id}`,
  site_id: e.site_id,
  ends: { a: [e.from[0]!, e.from[1]!], b: [e.to[0]!, e.to[1]!] },
});

const entityOfGas = (g: CompactModel["gas_lines"][number]): Entity => ({
  sig: "gas_line",
  x: (g.from[0]! + g.to[0]!) / 2,
  y: (g.from[1]! + g.to[1]!) / 2,
  len: g.length_m * 1000,
  label: `газ ${g.site_id}`,
  site_id: g.site_id,
  ends: { a: [g.from[0]!, g.from[1]!], b: [g.to[0]!, g.to[1]!] },
});

/**
 * Кабель «выключатель → светильник» (CompactCable): позиция — по связанным
 * предметам/под-элементам (ревью 469 №5): у кабеля нет собственных from/to.
 * Вершина выключателя — точка под-розетки группы (или центр группы);
 * вершина светильника — центр предмета. Не разрешилось — unresolved.
 */
const entityOfCable = (c: CompactModel["cables"][number], itemPos: Map<string, { x: number; y: number }>, subPos: Map<string, { x: number; y: number }>): Entity => {
  const a = subPos.get(`${c.switch_item_id}|s|${c.switch_sub_id}`) ?? itemPos.get(c.switch_item_id) ?? null;
  const b = itemPos.get(c.lamp_item_id) ?? null;
  const label = `связь выключатель→светильник ${c.site_id}`;
  if (!a || !b) {
    return { sig: "cable", x: 0, y: 0, len: c.length_mm, label, site_id: c.site_id, unresolved: true };
  }
  return {
    sig: "cable", x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, len: c.length_mm,
    label, site_id: c.site_id, ends: { a: [a.x, a.y], b: [b.x, b.y] },
  };
};

/**
 * Кабель-проводка (CompactElecCable): концы — первая и последняя вершина
 * vertex_list (точки узлов и предметов есть в компактной модели; ревью 469 №5).
 * Список вершин пуст — unresolved («нет данных»).
 */
const entityOfElecCable = (c: CompactModel["cables_socket"][number], what: string): Entity => {
  const label = `${what} ${c.type} ${c.site_id}`;
  const first = c.vertex_list[0];
  const last = c.vertex_list[c.vertex_list.length - 1];
  if (!first || !last) {
    return { sig: c.type, x: 0, y: 0, len: c.length_mm, label, site_id: c.site_id, unresolved: true };
  }
  return {
    sig: c.type, x: (first.x_mm + last.x_mm) / 2, y: (first.y_mm + last.y_mm) / 2, len: c.length_mm,
    label, site_id: c.site_id, ends: { a: [first.x_mm, first.y_mm], b: [last.x_mm, last.y_mm] },
    // полный маршрут — все вершины трассы (ревью 473 №5)
    path: c.vertex_list.map((v) => ({ x: v.x_mm, y: v.y_mm })),
  };
};

/**
 * Категория трубы по типу (включая специализированные коллекции климата,
 * ревью 469 №6: pipes_heat/pipes_warm_floor/pipes_conditioner/pipes_ventilation
 * сравниваются наравне с общими pipes).
 */
export function pipeCategory(type: string): CompareCategory {
  if (type === "drainage_pipe" || type === "water_pipe" || type === "water_hot_pipe") return "water";
  if (
    type === "warm_floor_pipe" || type === "heat_pipe_hot" || type === "heat_pipe_cold" ||
    type === "conditioner_drainage" || type.startsWith("ventpipe") || type.startsWith("warm_floor")
  ) return "heating";
  return "other";
}

/** Позиции центров контуров тёплого пола из исходной модели (см → мм). */
export function warmFloorPositions(raw: Record<string, unknown> | undefined): Map<string, [number, number]> {
  const out = new Map<string, [number, number]>();
  const src = raw?.["warm_floors"];
  if (src === null || typeof src !== "object") return out;
  for (const wf of Object.values(src as Record<string, { id?: string; polygon?: Array<{ x: number; y: number }> }>)) {
    if (!wf?.id || !Array.isArray(wf.polygon) || wf.polygon.length === 0) continue;
    const cx = wf.polygon.reduce((s, p) => s + p.x, 0) / wf.polygon.length;
    const cy = wf.polygon.reduce((s, p) => s + p.y, 0) / wf.polygon.length;
    out.set(wf.id, [cx * 10, cy * 10]);
  }
  return out;
}

/** Сущности модели по категориям сравнения (мм). */
export function modelEntities(cm: CompactModel, options: { warmFloorPos?: Map<string, [number, number]> } = {}): Bucket[] {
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
  for (const p of [...cm.pipes, ...cm.pipes_warm_floor, ...cm.pipes_conditioner, ...cm.pipes_heat, ...cm.pipes_ventilation]) {
    by(pipeCategory(p.type)).push(entityOfPipe(p));
  }
  // газ — не вода (ревью 469 №6): отдельная сигнатура в «прочем»
  for (const g of cm.gas_lines) by("other").push(entityOfGas(g));
  const itemPos = new Map(cm.items.map((it) => [it.site_id, { x: it.x_mm, y: it.y_mm }]));
  const subPos = new Map<string, { x: number; y: number }>();
  for (const it of cm.items) for (const s of it.socket_group ?? []) subPos.set(`${it.site_id}|s|${s.id}`, { x: s.x_mm, y: s.y_mm });
  for (const c of cm.cables) by("electric").push(entityOfCable(c, itemPos, subPos));
  for (const c of cm.cables_socket) by("electric").push(entityOfElecCable(c, "кабель розеток"));
  for (const c of cm.cables_conditioner) by("heating").push(entityOfElecCable(c, "кабель кондиционера"));
  for (const c of cm.cables_warm_floor) by("heating").push(entityOfElecCable(c, "кабель тёплого пола"));
  // щитки и тёплые полы — по позиции связанного предмета/контура (0,0 — габаритная сигнатура)
  for (const s of cm.shields) {
    const pos = itemPos.get(s.item) ?? { x: 0, y: 0 };
    by("electric").push({ sig: `shield/${s.rails}x${s.length_rails_din}`, x: pos.x, y: pos.y, len: 0, label: `щиток ${s.site_id}`, site_id: s.site_id });
  }
  for (const w of cm.warm_floors) {
    // позиция контура — из исходной модели (ревью 469 №6): без неё сигнатура
    // type+площадь и unresolved («нет данных»), нули не подставляются
    const pos = options.warmFloorPos?.get(w.site_id);
    const sig = `warm_floor:${w.type}:${Math.round(w.area_m2 * 100)}`;
    if (!pos) {
      by("heating").push({ sig, x: 0, y: 0, len: 0, label: `тёплый пол ${w.type} ${w.site_id} (${w.area_m2} м²)`, site_id: w.site_id, unresolved: true });
      continue;
    }
    by("heating").push({ sig, x: pos[0], y: pos[1], len: 0, label: `тёплый пол ${w.type} ${w.site_id} (${w.area_m2} м²)`, site_id: w.site_id });
  }
  for (const l of [...cm.led_strips, ...cm.stripes_light, ...cm.line_strips]) by("light").push(entityOfLine(l as never, "свет"));
  for (const r of cm.ceiling_rigels) by("other").push({ sig: "ceiling_rigel", x: (r.from[0]! + r.to[0]!) / 2, y: (r.from[1]! + r.to[1]!) / 2, len: Math.hypot(r.to[0]! - r.from[0]!, r.to[1]! - r.from[1]!), label: `потолочная закладная ${r.site_id}`, site_id: r.site_id, ends: { a: [r.from[0]!, r.from[1]!], b: [r.to[0]!, r.to[1]!] } });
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

/**
 * Расстояние сущностей (ревью 469 №6, 473 №5): точки — по центрам; линии — по
 * концам отрезка с учётом обратного направления (поворот вокруг центра меняет
 * концы, но не центр); трассы — по ВСЕМ вершинам в прямом и обратном порядке
 * (перенос внутренней вершины виден при прежних концах; иное число вершин —
 * иная трасса, сопоставления нет); длина — всегда (смена длины при прежних
 * концах — отличие); без концов — по центрам и длине.
 */
const entityDist = (a: Entity, b: Entity): number => {
  if (a.unresolved || b.unresolved) return Infinity;
  let d: number;
  if (a.ends && b.ends) {
    const pd = (p: [number, number], q: [number, number]): number => Math.hypot(p[0]! - q[0]!, p[1]! - q[1]!);
    const direct = Math.max(pd(a.ends.a, b.ends.a), pd(a.ends.b, b.ends.b));
    const reversed = Math.max(pd(a.ends.a, b.ends.b), pd(a.ends.b, b.ends.a));
    d = Math.min(direct, reversed);
  } else {
    d = Math.hypot(a.x - b.x, a.y - b.y);
  }
  if (a.path && b.path) {
    if (a.path.length !== b.path.length) return Infinity; // разная топология трассы
    const pv = (p: { x: number; y: number }, q: { x: number; y: number }): number => Math.hypot(p.x - q.x, p.y - q.y);
    let direct = 0;
    let reversed = 0;
    for (let i = 0; i < a.path.length; i++) {
      direct = Math.max(direct, pv(a.path[i]!, b.path[i]!));
      reversed = Math.max(reversed, pv(a.path[i]!, b.path[b.path.length - 1 - i]!));
    }
    d = Math.max(d, Math.min(direct, reversed));
  }
  // смена длины трассы сравнивается с допуском ЦЕЛИКОМ (ревью 477 major №5):
  // деление на два маскировало превышение заданного допуска (кабель 1000/1015 мм
  // при допуске 10 мм давал «без изменений»)
  return Math.max(d, Math.abs(a.len - b.len));
};

/**
 * Сопоставить два списка сущностей одной категории.
 * 1) совпадение позиции (≤ tolerance) — БЕЗ изменений; пара присваивается
 *    только при уникальности в ОБЕ стороны (ревью 469 №7): кандидат A должен
 *    быть единственным для B, и наоборот — иначе «нет данных»;
 * 2) перестановки: взаимно-ближайшие в радиусе move_radius;
 *    связи не взаимные или равные расстояния — «нет данных»;
 * 3) остальное — добавлено/удалено.
 * Сущности с неразрешённой позицией (unresolved) сопоставлению не подлежат:
 * равные числа одинаковой сигнатуры дают честное «нет данных», а не pass.
 */
function matchEntities(aList: Entity[], bList: Entity[], tolerance: number, moveRadius: number): Omit<CompareCategoryDiff, "category" | "group" | "label"> {
  const usedA = new Set<number>();
  const usedB = new Set<number>();
  let unchanged = 0;
  const ambiguous: CompareCategoryDiff["ambiguous"] = [];
  const dist = (i: number, j: number): number => entityDist(aList[i]!, bList[j]!);
  // кандидаты точного совпадения — симметрично, в обе стороны
  const candA: number[][] = aList.map((ea, i) => {
    if (ea.unresolved) return [];
    const out: number[] = [];
    for (let j = 0; j < bList.length; j++) {
      const eb = bList[j]!;
      if (eb.unresolved || eb.sig !== ea.sig) continue;
      if (dist(i, j) <= tolerance) out.push(j);
    }
    return out;
  });
  const candB: number[][] = bList.map((eb, j) => {
    if (eb.unresolved) return [];
    const out: number[] = [];
    for (let i = 0; i < aList.length; i++) {
      const ea = aList[i]!;
      if (ea.unresolved || ea.sig !== eb.sig) continue;
      if (dist(i, j) <= tolerance) out.push(i);
    }
    return out;
  });
  // 1) совпадение позиции с уникальностью в ОБЕ стороны (ревью 469 №7):
  // пара присваивается, когда кандидат уникален у обоих; оспариваемый
  // кандидат (несколько претендентов) — «нет данных» для обеих сторон
  for (let i = 0; i < aList.length; i++) {
    const a = aList[i]!;
    if (a.unresolved || usedA.has(i)) continue;
    if (candA[i]!.length > 1) {
      usedA.add(i);
      ambiguous.push({ a: toEntry(a), b: null, reason: `несколько кандидатов той же сигнатуры в радиусе ${tolerance} мм (${candA[i]!.length}) — сопоставление неоднозначно` });
      continue;
    }
    if (candA[i]!.length === 1) {
      const j = candA[i]![0]!;
      if (candB[j]!.length === 1) {
        usedA.add(i);
        usedB.add(j);
        unchanged++;
      } else {
        // единственный кандидат B оспаривают несколько сущностей A
        usedA.add(i);
        ambiguous.push({ a: toEntry(a), b: null, reason: `кандидат совпадает с несколькими сущностями в радиусе ${tolerance} мм (${candB[j]!.length}) — сопоставление неоднозначно` });
      }
    }
  }
  for (let j = 0; j < bList.length; j++) {
    const b = bList[j]!;
    if (b.unresolved || usedB.has(j)) continue;
    if (candB[j]!.length > 1) {
      usedB.add(j);
      ambiguous.push({ a: null, b: toEntry(b), reason: `несколько кандидатов той же сигнатуры в радиусе ${tolerance} мм (${candB[j]!.length}) — сопоставление неоднозначно` });
      continue;
    }
    if (candB[j]!.length === 1) {
      const i = candB[j]![0]!;
      if (candA[i]!.length > 1) {
        // единственный кандидат A оспаривают несколько сущностей B
        usedB.add(j);
        ambiguous.push({ a: null, b: toEntry(b), reason: `кандидат совпадает с несколькими сущностями в радиусе ${tolerance} мм (${candA[i]!.length}) — сопоставление неоднозначно` });
      }
    }
  }
  // 1b) неразрешённые позиции: пары по сигнатуре при равных числах — «нет данных»,
  // разница чисел — добавлено/удалено (позиции нет — перенос не доказывается)
  const unresolvedA = aList.map((e, i) => ({ e, i })).filter(({ e }) => e.unresolved);
  const unresolvedB = bList.map((e, j) => ({ e, j })).filter(({ e }) => e.unresolved);
  const bySigB = new Map<string, number[]>();
  for (const { e, j } of unresolvedB) bySigB.set(e.sig, [...(bySigB.get(e.sig) ?? []), j]);
  for (const { e, i } of unresolvedA) {
    const js = bySigB.get(e.sig) ?? [];
    if (js.length > 0) {
      const j = js.shift()!;
      usedA.add(i);
      usedB.add(j);
      ambiguous.push({ a: toEntry(e), b: toEntry(bList[j]!), reason: `позиция не разрешилась (нет координат в модели) — совпадение по сигнатуре не доказывает отсутствие изменений («нет данных»)` });
    } else {
      usedA.add(i);
      ambiguous.push({ a: toEntry(e), b: null, reason: `позиция не разрешилась (нет координат в модели) — изменение не доказано и не опровергнуто («нет данных»)` });
    }
  }
  for (const { e, j } of unresolvedB) {
    if (!usedB.has(j)) {
      usedB.add(j);
      ambiguous.push({ a: null, b: toEntry(e), reason: `позиция не разрешилась (нет координат в модели) — изменение не доказано и не опровергнуто («нет данных»)` });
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
  // 3) добавлено/удалено; сущность с кандидатом той же сигнатуры в радиусе
  // move_radius — «нет данных» в ОБОИХ направлениях (ревью 473 доп. major 1):
  // спорная связь (не взаимная или спорная взаимность) не доказывает ни
  // перенос, ни добавление/удаление — независимо от порядка сравнения
  const added: DiffEntry[] = [];
  const removed: DiffEntry[] = [];
  for (const { e: eb, j } of restB) {
    if (usedB.has(j)) continue;
    if (nearestA.get(j) !== undefined) {
      ambiguous.push({ a: null, b: toEntry(eb), reason: "кандидат той же сигнатуры есть, взаимно-ближайшее сопоставление не сложилось — «нет данных»" });
      usedB.add(j);
      continue;
    }
    added.push(toEntry(eb));
  }
  for (const { e: ea, i } of restA) {
    if (usedA.has(i)) continue;
    if (nearestB.get(i) !== undefined) {
      ambiguous.push({ a: toEntry(ea), b: null, reason: "кандидат той же сигнатуры есть, взаимно-ближайшее сопоставление не сложилось — «нет данных»" });
      usedA.add(i);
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
 * raw_a/raw_b — исходные (сырые) модели: из них читается геометрия, потерянная
 * при компактизации (центры контуров тёплого пола; ревью 469 №6).
 */
export function compareCompactModels(
  a: CompactModel,
  b: CompactModel,
  options: { tolerance_mm: number; raw_a?: Record<string, unknown>; raw_b?: Record<string, unknown> },
): VariantCompareReport {
  if (!(options.tolerance_mm > 0)) {
    throw new McpError("INVALID_ARGUMENT", "tolerance_mm должен быть положительным числом (мм)");
  }
  const moveRadius = options.tolerance_mm * 10;
  const bucketsA = modelEntities(a, { warmFloorPos: warmFloorPositions(options.raw_a) });
  const bucketsB = modelEntities(b, { warmFloorPos: warmFloorPositions(options.raw_b) });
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
