// Межлистовая координация (этап 468, P1 часть 2) — офлайн, только чтение.
//
// Проверки согласованности разделов одной модели: техника ↔ питание/вода/слив,
// мебель ↔ розетки/выключатели/люки, свет ↔ потолок/высоты, климат ↔
// дренаж/питание/доступ к сервису, чистовые уровни ↔ пороги. Статусы — модель
// скила remont-normy (SKILL_STATUS): pass/conflict/unknown/not_applicable.
//
// Пороги — ТОЛЬКО из профиля (CoordinationProfile): порог не задан → unknown
// с запросом. Пересечение на виде сверху — «ручная сверка в разрезе»
// (section manual, статус unknown): вид сверху не доказывает 3D-коллизию.
// Модель не мутирует (structuredClone на входе инструмента; здесь — чтение).
import { compactModel, type CompactItem, type CompactModel } from "../model/compact.ts";
import { toModel } from "../model/canonical.ts";
import type { Model } from "../model/types.ts";
import { pointInPolygon } from "../model/geometry.ts";
import { roomPolygons } from "../model/rooms.ts";
import { KIND_BY_HOLE_TYPE } from "../model/openings.ts";
import { framePoly, polysIntersect, polysDistance, type Frame, type Poly } from "./geometry.ts";
import { auditModelInput } from "./model-input.ts";
import { validateCoordinationProfile, validateSurvey } from "./validate.ts";
import { SKILL_STATUS, type AuditResult, type AuditStatus, type Criterion, type SurveyRecord } from "./types.ts";
import { McpError } from "../errors.ts";

// ---------------------------------------------------------------- профиль

export type CoordinationProfile = {
  id: string;
  label?: string;
  /** Техника: радиусы поиска точек подключения (мм; не задан → unknown). */
  appliance?: {
    socket_radius_mm?: number;
    water_radius_mm?: number;
    drain_radius_mm?: number;
  };
  /** Мебель ↔ розетки/выключатели/люки: на сколько расширить контур мебели (мм). */
  furniture?: { overlap_margin_mm?: number };
  /** Климат (кондиционеры): радиусы (мм). */
  climate?: {
    socket_radius_mm?: number;
    drain_radius_mm?: number;
  };
  /** Чистовые уровни ↔ пороги: максимальный перепад ЧП соседних помещений (мм). */
  floor_levels?: { max_diff_mm?: number };
};

/** Величина с единицами (как в audit). */
type Quantity = { value: number; unit: "mm" | "deg" | "ratio" };

type Draft = {
  key: string;
  check: string;
  section: "geometry" | "manual";
  status: AuditStatus;
  room?: string | null;
  objects?: string[];
  fact?: Quantity | null;
  criterion?: Criterion | null;
  sources?: string[];
  explanation: string;
  needs?: string[];
};

function result(d: Draft): AuditResult {
  return {
    key: d.key,
    scenario: null,
    check: d.check,
    section: d.section,
    status: d.status,
    skill_status: SKILL_STATUS[d.status],
    room: d.room ?? null,
    objects: d.objects ?? [],
    fact: d.fact ?? null,
    criterion: d.criterion ?? null,
    sources: d.sources ?? [],
    explanation: d.explanation,
    needs: d.needs ?? [],
  };
}

const mm = (value: number): Quantity => ({ value: Math.round(value), unit: "mm" });

// ---------------------------------------------------------------- роли сущностей

/**
 * Роли сущностей — по КАТАЛОЖНЫМ типам (ревью 477 major №6): произвольная
 * подстрока «socket»/«water_» в имени больше не делает сущность точкой
 * подключения (socket_tv — телевизионный разъём, не питание; floor_water_heater
 * — прибор, а не точка подвода воды).
 */

/** Силовые розетки: каталожный белый список имён (пристенные, 380/мощность,
 *  потолочная/напольная/мебельная — src/model/electric.ts). */
const POWER_SOCKET_NAMES = new Set([
  "socket", "socket_ip44", "socket_power", "socket_380",
  "ceiling_socket", "floor_socket", "furniture_socket",
]);

/** Точки воды: выводы waterspot_* КРОМЕ drainage (канализация — слив), стояки,
 *  ввод водоснабжения, коллектор — набор подключаемых к water_pipe/water_hot_pipe
 *  (src/model/pipes.ts PIPE_CONNECTABLE) + составные имена merges (waterspot_*). */
const WATER_SOURCE_NAMES = new Set([
  "waterspot_cold", "waterspot_hot", "waterspot_cold_hot", "waterspot_collector",
  "water", "ceiling_water", "water_column_cold", "water_column_hot",
]);

/** Точки слива: канализационные выводы, стояк канализации; стояк water
 *  подключается и к drainage_pipe (PIPE_CONNECTABLE.drainage). */
const DRAIN_SOURCE_NAMES = new Set([
  "waterspot_drainage", "waterspot_drainage_cold", "waterspot_drainage_hot", "waterspot_drainage_cold_hot",
  "drainage_column", "water",
]);

const isPowerSocketName = (name: string): boolean => POWER_SOCKET_NAMES.has(name);
const isWaterSourceName = (name: string): boolean =>
  WATER_SOURCE_NAMES.has(name) || /^waterspot_(?!drainage)/.test(name);
const isDrainSourceName = (name: string): boolean =>
  DRAIN_SOURCE_NAMES.has(name) || /^waterspot_drainage/.test(name);
const isConditionerDrainSourceName = (name: string): boolean => /^conditioner_drainage/.test(name);

const RE_SWITCH = /switch|выключ/i;
const RE_HATCH = /hatch|ревиз|люк/i;
const RE_GAS = /gas|газ/i;

/** Техника с точками подключения: роль → требуемые подключения. */
type ApplianceKind = "dishwasher" | "washer" | "oven" | "stove" | "boiler";

const APPLIANCE_PATTERNS: Array<[ApplianceKind, RegExp]> = [
  ["dishwasher", /dishwasher|посудомой/i],
  ["washer", /washing_machine|^washer|стиральн/i],
  ["oven", /^oven|_oven$|built_in_oven|духовк/i],
  ["stove", /stove|cooktop|hob|^plate|плит|варочн/i],
  ["boiler", /boiler|water_heater|водонагрев/i],
];

function applianceKindOf(it: CompactItem): ApplianceKind | null {
  for (const [kind, re] of APPLIANCE_PATTERNS) if (re.test(it.name)) return kind;
  return null;
}

const isLightItem = (it: CompactItem): boolean => /chandelier|lamp|spot|sconce|track|light|led|люстр|светильник|бра|торшер/i.test(it.name);
const isConditioner = (it: CompactItem): boolean => /conditioner|кондицион/i.test(it.name);

/** Предмет-мебель: не техника, не электрика/свет/вода/люк, с габаритами. */
function isFurnitureItem(it: CompactItem): boolean {
  if (!(it.width_mm > 0 && it.depth_mm > 0)) return false;
  if (/socket|switch|light|lamp|spot|wire|cable|led|chandelier|track|strip|sconce|thermostat/i.test(it.name)) return false;
  if (/hatch|ревиз|люк/i.test(it.name)) return false; // люк не перекрывает сам себя (ревью 469 №10)
  if (applianceKindOf(it) !== null || isConditioner(it)) return false;
  if (/waterspot|water_|radiator|boiler|warm/i.test(it.name)) return false;
  return true;
}

function frameOf(it: CompactItem): Frame {
  return { cx: it.x_mm, cy: it.y_mm, angleDeg: it.angle_deg ?? 0, hw: it.width_mm / 2, hd: it.depth_mm / 2 };
}

/**
 * Точки розеток/выключателей: предметы + под-розетки групп (ревью 469 №9):
 *  - демонтированные предметы не дают точек подключения;
 *  - у группы socket_group точкой подключения является под-элемент (реальная
 *    точка на стене), а не «основание» группы: группа с единственным
 *    light_switch — выключатель, а не силовая розетка (ui-ref-elec-cable);
 *  - питание даёт ТОЛЬКО силовая розетка по каталожному белому списку
 *    (ревью 477 major №6): socket_tv/socket_usb и прочие слаботочные —
 *    kind "socket", но power: false.
 */
function socketPoints(cm: CompactModel): Array<{ x: number; y: number; name: string; site_id: string; kind: "socket" | "switch"; power: boolean }> {
  const out: Array<{ x: number; y: number; name: string; site_id: string; kind: "socket" | "switch"; power: boolean }> = [];
  for (const it of cm.items) {
    if (it.demount) continue;
    const subs = it.socket_group ?? [];
    if (subs.length > 0) {
      for (const sub of subs) {
        const kind: "socket" | "switch" = RE_SWITCH.test(sub.name) || !RE_SOCKET_LIKE.test(sub.name) ? "switch" : "socket";
        out.push({ x: sub.x_mm, y: sub.y_mm, name: sub.name, site_id: `${it.site_id}/${sub.id}`, kind, power: isPowerSocketName(sub.name) });
      }
      continue;
    }
    if (RE_SOCKET_LIKE.test(it.name)) out.push({ x: it.x_mm, y: it.y_mm, name: it.name, site_id: it.site_id, kind: "socket", power: isPowerSocketName(it.name) });
    else if (RE_SWITCH.test(it.name)) out.push({ x: it.x_mm, y: it.y_mm, name: it.name, site_id: it.site_id, kind: "switch", power: false });
  }
  return out;
}

/** Любая розеткоподобная точка (силовая или слаботочная) — для сверки с мебелью. */
const RE_SOCKET_LIKE = /socket|розетк/i;

/** Наличие сущности типа где-либо в модели (для различия «конфликт»/«не нарисовано»). */
const hasAny = (cm: CompactModel, re: RegExp): boolean => cm.items.some((it) => re.test(it.name));

/**
 * Источники воды/слива/питания в радиусе: точки по каталожным белым спискам,
 * трубы — ТОЛЬКО с явной связью с прибором (ревью 477 major №6): близость
 * середины трубы к прибору не доказывает подключение (труба без связи —
 * отдельный отрицательный исход, «нет данных», а не pass).
 * Возвращает измеренное расстояние и id подтверждающего объекта (ревью 469 №9).
 */
function connectionNear(
  cm: CompactModel,
  app: CompactItem,
  radius: number,
  what: "water" | "drain" | "socket" | "conditioner_drain",
): { found: string | null; anyInModel: boolean; distance_mm: number | null; source_id: string | null; unlinked_pipes: number } {
  let anyInModel = false;
  let distance: number | null = null;
  let sourceId: string | null = null;
  let unlinkedPipes = 0;
  const dist = (x: number, y: number): number => Math.hypot(x - app.x_mm, y - app.y_mm);
  if (what === "socket") {
    // только СИЛОВЫЕ розетки по каталожному списку (ревью 469 №9, 477 №6):
    // выключатель и слаботочные разъёмы (socket_tv и т. п.) — не питание
    for (const s of socketPoints(cm)) {
      if (!s.power) continue;
      anyInModel = true;
      const d = dist(s.x, s.y);
      if (d <= radius && (distance === null || d < distance)) {
        distance = d;
        sourceId = s.site_id;
      }
    }
    return { found: distance !== null ? `розетка ${sourceId}` : null, anyInModel, distance_mm: distance, source_id: sourceId, unlinked_pipes: 0 };
  }
  const isSource = what === "drain"
    ? isDrainSourceName
    : what === "conditioner_drain"
      ? isConditionerDrainSourceName
      : isWaterSourceName;
  let foundLabel: string | null = null;
  const consider = (id: string, name: string, d: number, what2: string): void => {
    anyInModel = true;
    if (d <= radius && (distance === null || d < distance)) {
      distance = d;
      sourceId = id;
      foundLabel = `${name} ${id} (${what2})`;
    }
  };
  for (const it of cm.items) {
    if (it.site_id === app.site_id || it.demount) continue;
    if (!isSource(it.name)) continue;
    consider(it.site_id, it.name, dist(it.x_mm, it.y_mm), "в радиусе");
  }
  for (const p of cm.pipes) {
    const pipeRe =
      what === "drain" ? /drainage_pipe/ : what === "conditioner_drain" ? /conditioner_drainage/ : /water_pipe|water_hot_pipe/;
    if (!pipeRe.test(p.type)) continue;
    if (p.connected.includes(app.site_id)) {
      anyInModel = true;
      if (distance === null || distance > 0) {
        distance = 0; // подключение прибора — точное, расстояние не измеряется
        sourceId = p.site_id;
        foundLabel = `труба ${p.type} ${p.site_id} (подключена)`;
      }
      continue;
    }
    // труба без явной связи с прибором: близость середины не подключение
    // (ревью 477 major №6) — фиксируется отдельно, «нет данных»
    unlinkedPipes++;
  }
  if (what !== "conditioner_drain") {
    // эвристика «соседний прибор» УДАЛЕНА (ревью 473 №9): мойка рядом с ПММ —
    // не точка подключения и не основание для pass. Вода — водорозетка/
    // коллектор или подключённая труба; слив — сифон/канализация или
    // подключённая труба. Нет ни одного источника в модели — unknown.
  }
  return { found: foundLabel, anyInModel, distance_mm: distance, source_id: sourceId, unlinked_pipes: unlinkedPipes };
}

// ---------------------------------------------------------------- проверки

function applianceChecks(cm: CompactModel, profile: CoordinationProfile): AuditResult[] {
  const out: AuditResult[] = [];
  const apps = cm.items.filter((it) => applianceKindOf(it) !== null && !it.demount);
  const a = profile.appliance ?? {};
  const radiusSocket = a.socket_radius_mm;
  const radiusWater = a.water_radius_mm;
  const radiusDrain = a.drain_radius_mm;
  for (const app of apps) {
    const kind = applianceKindOf(app)!;
    const label = `${app.name} ${app.site_id}`;
    // питание
    const needPower = kind !== "stove" || !RE_GAS.test(app.name);
    if (kind === "stove" && !/electric|induction|электр|индукц/i.test(app.name) && !RE_GAS.test(app.name)) {
      out.push(result({
        key: `coord.appliance.${app.site_id}.power`, check: `Техника: питание ${label}`, section: "manual", status: "unknown",
        objects: [app.site_id], sources: ["model"],
        explanation: `Топливо/тип плиты ${label} не определён (имя каталога без gas/electric) — требование розетки не назначается автоматически.`,
        needs: [`тип плиты ${label}: газовая (розетка не требуется) или электрическая (отдельная линия)`],
      }));
    } else if (!needPower) {
      out.push(result({
        key: `coord.appliance.${app.site_id}.power`, check: `Техника: питание ${label}`, section: "geometry", status: "not_applicable",
        objects: [app.site_id], sources: ["model"],
        explanation: `Плита ${label} газовая (имя каталога) — электрическое питание не требуется; газовую подводку проверяет инженер по gas_lines.`,
      }));
    } else if (radiusSocket === undefined) {
      out.push(result({
        key: `coord.appliance.${app.site_id}.power`, check: `Техника: питание ${label}`, section: "geometry", status: "unknown",
        objects: [app.site_id], sources: ["model"],
        explanation: `Радиус поиска розетки не задан в профиле (${profile.id}.appliance.socket_radius_mm) — проверка не выполняется.`,
        needs: ["радиус поиска розетки для техники (мм) — профиль сценария"],
      }));
    } else {
      const r = connectionNear(cm, app, radiusSocket, "socket");
      out.push(result({
        key: `coord.appliance.${app.site_id}.power`, check: `Техника: питание ${label}`, section: "geometry",
        status: r.found ? "pass" : r.anyInModel ? "conflict" : "unknown",
        objects: [app.site_id, ...(r.source_id ? [r.source_id] : [])],
        fact: r.found && r.distance_mm !== null ? mm(r.distance_mm) : null,
        criterion: { op: "<=", value: radiusSocket, unit: "mm" },
        sources: ["model", `profile:${profile.id}`],
        explanation: r.found
          ? `Розетка в радиусе ${radiusSocket} мм: ${r.found}, измеренное расстояние ${Math.round(r.distance_mm ?? 0)} мм. Высота и доступ — ручная сверка в разрезе.`
          : r.anyInModel
            ? `Розеток в модели нет в радиусе ${radiusSocket} мм от ${label}.`
            : `На листе электрики нет ни одной розетки: отсутствие розетки у прибора не доказано (лист может быть не нарисован).`,
        needs: r.found ? [] : r.anyInModel ? [] : ["розетки на листе электрики или подтверждение, что лист полный"],
      }));
    }
    // вода и слив (не требуются плите и духовке)
    if (kind === "dishwasher" || kind === "washer" || kind === "boiler") {
      const conns: Array<{ what: "water" | "drain"; radius?: number; title: string; key: string; need: string }> = [
        { what: "water", radius: radiusWater, title: "вывод воды", key: "water", need: "радиус поиска вывода воды (мм) — профиль сценария" },
        { what: "drain", radius: radiusDrain, title: "слив", key: "drain", need: "радиус поиска слива (мм) — профиль сценария" },
      ];
      for (const c of conns) {
        if (c.radius === undefined) {
          out.push(result({
            key: `coord.appliance.${app.site_id}.${c.key}`, check: `Техника: ${c.title} ${label}`, section: "geometry", status: "unknown",
            objects: [app.site_id], sources: ["model"],
            explanation: `Радиус поиска «${c.title}» не задан в профиле (${profile.id}.appliance.${c.key}_radius_mm).`,
            needs: [c.need],
          }));
          continue;
        }
        const r = connectionNear(cm, app, c.radius, c.what);
        const unlinkedOnly = !r.found && !r.anyInModel && r.unlinked_pipes > 0;
        out.push(result({
          key: `coord.appliance.${app.site_id}.${c.key}`, check: `Техника: ${c.title} ${label}`, section: "geometry",
          status: r.found ? "pass" : r.anyInModel ? "conflict" : "unknown",
          objects: [app.site_id, ...(r.source_id ? [r.source_id] : [])],
          fact: r.found && r.distance_mm !== null ? mm(r.distance_mm) : null,
          criterion: { op: "<=", value: c.radius, unit: "mm" },
          sources: ["model", `profile:${profile.id}`],
          explanation: r.found
            ? `«${c.title}» в радиусе ${c.radius} мм: ${r.found}, измеренное расстояние ${Math.round(r.distance_mm ?? 0)} мм.`
            : r.anyInModel
              ? `«${c.title}» не найден в радиусе ${c.radius} мм от ${label}.`
              : unlinkedOnly
                ? `Труба «${c.title}» на плане есть (${r.unlinked_pipes}), но явная связь с ${label} в модели не отмечена — близость трубы не доказывает подключение («нет данных»).`
                : `На плане нет ни одного источника «${c.title}» — отсутствие не доказано (лист воды/канализации может быть не нарисован).`,
          needs: r.found || r.anyInModel
            ? []
            : unlinkedOnly
              ? [`явная связь трубы «${c.title}» с ${label} на плане (подключение прибора) или подтверждение, что труба не его`]
              : ["точки воды/канализации на плане или подтверждение, что лист полный"],
        }));
      }
    }
  }
  return out;
}

function furnitureChecks(cm: CompactModel, profile: CoordinationProfile): AuditResult[] {
  const out: AuditResult[] = [];
  // ревью 469 №11: порог не задан — неопределённость с запросом, ноль не подставляется
  const margin = profile.furniture?.overlap_margin_mm;
  const points = socketPoints(cm);
  const hatches = cm.items.filter((it) => RE_HATCH.test(it.name) && !it.demount);
  // мебель: без техники/электрики/люков (люк не перекрывает сам себя — ревью 469 №10)
  // и без демонтированной (ревью 469 №10)
  const furniture = cm.items.filter((it) => isFurnitureItem(it) && !it.demount);
  const blockerOf = (x: number, y: number): CompactItem | undefined =>
    margin === undefined ? undefined : furniture.find((f) => pointInPolyExpanded(framePoly(frameOf(f)), { x, y }, margin));
  // розетки/выключатели: перекрытые — ручная сверка в разрезе
  let clear = 0;
  const overlappedIds: string[] = [];
  if (margin !== undefined) {
    for (const s of points) {
      const blocker = blockerOf(s.x, s.y);
      if (blocker) {
        overlappedIds.push(s.site_id);
        out.push(result({
          key: `coord.furniture.overlap.${s.site_id}`, check: `Мебель перекрывает ${s.kind === "socket" ? "розетку" : "выключатель"} ${s.site_id}`, section: "manual",
          status: "unknown", objects: [blocker.site_id, s.site_id], sources: ["model"],
          explanation: `Точка ${s.name} ${s.site_id} внутри контура мебели ${blocker.name} ${blocker.site_id} на виде сверху (запас ${margin} мм). Пересечение на виде сверху — не доказанная коллизия: нужна ручная сверка в разрезе (высоты розетки и фасада/корпуса).`,
          needs: [`высота установки ${s.site_id} (over_floor) против высоты цоколя/фасада ${blocker.site_id} — ручная сверка в разрезе`],
        }));
      } else {
        clear++;
      }
    }
  }
  if (margin === undefined) {
    out.push(result({
      key: "coord.furniture.sockets_clear", check: "Мебель: розетки и выключатели вне контуров мебели", section: "manual",
      status: "unknown", objects: [], sources: ["model"],
      explanation: `Запас пересечения мебели не задан в профиле (${profile.id}.furniture.overlap_margin_mm) — сверка перекрытий не выполняется.`,
      needs: ["порог overlap_margin_mm (мм) — профиль сценария (furniture)"],
    }));
  } else if (points.length === 0) {
    out.push(result({
      key: "coord.furniture.sockets_clear", check: "Мебель: розетки и выключатели вне контуров мебели", section: "manual",
      status: "unknown", objects: [], sources: ["model"],
      explanation: "На листе электрики нет розеток и выключателей — сверка с мебелью невозможна.",
      needs: ["розетки и выключатели на плане или подтверждение, что лист полный"],
    }));
  } else {
    // сводный статус учитывает ВСЕ пересечения (ревью 469 №10): есть перекрытия —
    // unknown, а не pass; вопрос остаётся открытым до ручной сверки
    out.push(result({
      key: "coord.furniture.sockets_clear", check: "Мебель: розетки и выключатели вне контуров мебели", section: "manual",
      status: overlappedIds.length > 0 ? "unknown" : "pass",
      objects: overlappedIds, sources: ["model"],
      explanation: overlappedIds.length > 0
        ? `Перекрыты мебелью на виде сверху ${overlappedIds.length} из ${points.length} точек (запас ${margin} мм) — вопрос открыт до ручной сверки в разрезе (перекрытые перечислены отдельными записями unknown).`
        : `На виде сверху не перекрыты мебелью все ${clear} из ${points.length} точек (запас ${margin} мм).`,
    }));
  }
  // ревизионные люки
  if (hatches.length === 0) {
    out.push(result({
      key: "coord.furniture.hatches", check: "Мебель: ревизионные люки", section: "manual",
      status: "not_applicable", objects: [], sources: ["model"],
      explanation: "Предметов-люков в модели нет (тип «ревизионный люк» в стене редактором не найден — проверяются только люки в полу, floor_hatch); сверка не выполняется.",
    }));
  } else if (margin === undefined) {
    out.push(result({
      key: "coord.furniture.hatches", check: "Мебель: ревизионные люки", section: "manual",
      status: "unknown", objects: hatches.map((h) => h.site_id), sources: ["model"],
      explanation: `Люки в модели есть (${hatches.map((h) => h.site_id).join(", ")}), но запас пересечения не задан в профиле (${profile.id}.furniture.overlap_margin_mm) — сверка не выполняется.`,
      needs: ["порог overlap_margin_mm (мм) — профиль сценария (furniture)"],
    }));
  } else {
    for (const h of hatches) {
      // расстояние между КОНТУРАМИ люка и мебели сравнивается с запасом профиля
      // (ревью 477 major №7): точное пересечение (нулевое) ловит только наложение,
      // зазор меньше запаса — тоже ручная сверка; пересечение = расстояние 0
      const hatchPoly = framePoly(frameOf(h));
      let blocker: CompactItem | undefined;
      let minGap = Infinity;
      for (const f of furniture) {
        const gap = polysDistance(hatchPoly, framePoly(frameOf(f)));
        if (gap < minGap) {
          minGap = gap;
          blocker = gap <= margin ? f : undefined;
        }
      }
      out.push(result({
        key: `coord.furniture.hatch.${h.site_id}`, check: `Мебель над люком ${h.name} ${h.site_id}`, section: "manual",
        status: blocker ? "unknown" : "pass", objects: blocker ? [blocker.site_id, h.site_id] : [h.site_id], sources: ["model"],
        explanation: blocker
          ? `Люк ${h.site_id} ближе к контуру ${blocker.name} ${blocker.site_id}, чем запас ${margin} мм (${Math.round(minGap)} мм между контурами) — ручная сверка в разрезе.`
          : `Люк ${h.site_id} не перекрыт мебелью на виде сверху (минимальное расстояние до контуров мебели ${minGap === Infinity ? "не измерено (мебели нет)" : `${Math.round(minGap)} мм`} при запасе ${margin} мм).`,
        needs: blocker ? ["доступ к люку: ручная сверка в разрезе"] : [],
      }));
    }
  }
  return out;
}

/** Точка в полигоне с запасом (по прямоугольной норме: расширение рамки проверкой 8 направлений не требуется —
 *  достаточно проверки точки и 4 смещений по осям). */
function pointInPolyExpanded(poly: Poly, p: { x: number; y: number }, margin: number): boolean {
  if (pointInPolygon(poly as never, p as never)) return true;
  if (margin <= 0) return false;
  for (const [dx, dy] of [[margin, 0], [-margin, 0], [0, margin], [0, -margin]] as const) {
    if (pointInPolygon(poly as never, { x: p.x + dx, y: p.y + dy } as never)) return true;
  }
  return false;
}

function lightChecks(cm: CompactModel, _profile: CoordinationProfile): AuditResult[] {
  const out: AuditResult[] = [];
  const rigels = cm.ceiling_rigels;
  const rigelPolys: Poly[] = rigels.map((r) => {
    // полоса от стены до стены: прямоугольник по оси и ширине
    const dx = r.to[0]! - r.from[0]!;
    const dy = r.to[1]! - r.from[1]!;
    const len = Math.hypot(dx, dy) || 1;
    const ux = dx / len;
    const uy = dy / len;
    const hw = r.width_mm / 2;
    return [
      { x: r.from[0]! - uy * hw, y: r.from[1]! + ux * hw },
      { x: r.to[0]! - uy * hw, y: r.to[1]! + ux * hw },
      { x: r.to[0]! + uy * hw, y: r.to[1]! - ux * hw },
      { x: r.from[0]! + uy * hw, y: r.from[1]! - ux * hw },
    ];
  });
  const lights: Array<{ label: string; site_id: string; x: number; y: number; over_floor_mm?: number }> = [];
  for (const it of cm.items) {
    if (isLightItem(it)) lights.push({ label: `предмет ${it.name}`, site_id: it.site_id, x: it.x_mm, y: it.y_mm, over_floor_mm: it.over_floor_mm });
  }
  // линии света: пересечение отрезка с полосой закладной проверяется ПО ВСЕМУ
  // отрезку (ревью 469 №10): тонкая полоса линии против полигона закладной
  const lightLinePolys: Array<{ site_id: string; type: string; poly: Poly }> = [];
  for (const s of [...cm.led_strips, ...cm.stripes_light, ...cm.line_strips]) {
    const dx = s.to[0]! - s.from[0]!;
    const dy = s.to[1]! - s.from[1]!;
    const len = Math.hypot(dx, dy);
    if (!(len > 0)) continue;
    const ux = dx / len;
    const uy = dy / len;
    const hw = 1; // 1 мм — номинальная ширина линии на виде сверху
    lightLinePolys.push({
      site_id: s.site_id,
      type: s.type,
      poly: [
        { x: s.from[0]! - uy * hw, y: s.from[1]! + ux * hw },
        { x: s.to[0]! - uy * hw, y: s.to[1]! + ux * hw },
        { x: s.to[0]! + uy * hw, y: s.to[1]! - ux * hw },
        { x: s.from[0]! + uy * hw, y: s.from[1]! - ux * hw },
      ],
    });
    lights.push({ label: `линия света ${s.type}`, site_id: s.site_id, x: (s.from[0]! + s.to[0]!) / 2, y: (s.from[1]! + s.to[1]!) / 2 });
  }
  let overlaps = 0;
  const overlappedLightIds: string[] = [];
  const reportedLights = new Set<string>();
  for (const l of lights) {
    const hit = rigelPolys.findIndex((poly) => pointInPolygon(poly as never, { x: l.x, y: l.y } as never));
    if (hit >= 0) {
      overlaps++;
      overlappedLightIds.push(l.site_id);
      reportedLights.add(l.site_id);
      out.push(result({
        key: `coord.light.rigel.${l.site_id}`, check: `Свет на потолочной закладной ${rigels[hit]!.site_id}`, section: "manual",
        status: "unknown", objects: [l.site_id, rigels[hit]!.site_id], sources: ["model"],
        explanation: `Светило ${l.label} ${l.site_id} внутри полосы закладной ${rigels[hit]!.site_id} на виде сверху — ручная сверка в разрезе (отметки потолка и светильника).`,
        needs: ["отметки закладной и светильника — ручная сверка в разрезе"],
      }));
    }
  }
  // отрезки линий света: пересечение всего отрезка с полосой закладной
  for (const line of lightLinePolys) {
    if (reportedLights.has(line.site_id)) continue;
    const hit = rigelPolys.findIndex((poly) => polysIntersect(poly, line.poly));
    if (hit < 0) continue;
    // центр линии мог быть вне полосы — пересечение ближе к концу (ревью 469 №10)
    overlaps++;
    overlappedLightIds.push(line.site_id);
    out.push(result({
      key: `coord.light.rigel.${line.site_id}`, check: `Свет на потолочной закладной ${rigels[hit]!.site_id}`, section: "manual",
      status: "unknown", objects: [line.site_id, rigels[hit]!.site_id], sources: ["model"],
      explanation: `Отрезок линии света ${line.type} ${line.site_id} пересекает полосу закладной ${rigels[hit]!.site_id} на виде сверху — ручная сверка в разрезе.`,
      needs: ["отметки закладной и светильника — ручная сверка в разрезе"],
    }));
  }
  if (rigels.length > 0) {
    // сводный статус учитывает ВСЕ пересечения (ревью 469 №10): есть пересечения —
    // unknown, не pass; вопрос открыт до ручной сверки
    out.push(result({
      key: "coord.light.rigels_clear", check: "Свет: пересечения с потолочными закладными", section: "manual",
      status: overlaps > 0 ? "unknown" : "pass", objects: overlappedLightIds, sources: ["model"],
      explanation: overlaps > 0
        ? `Закладных: ${rigels.length}; пересечений на виде сверху: ${overlaps} — вопрос открыт до ручной сверки в разрезе (пересечения перечислены отдельными записями unknown).`
        : `Закладных: ${rigels.length}; пересечений на виде сверху нет.`,
    }));
  } else {
    out.push(result({
      key: "coord.light.rigels_clear", check: "Свет: пересечения с потолочными закладными", section: "manual",
      status: "not_applicable", objects: [], sources: ["model"],
      explanation: "Потолочные закладные в модели не размечены — сверка света с ними не выполняется.",
    }));
  }
  // высоты: светильник выше total_height
  const total = cm.total_height_mm;
  if (typeof total === "number" && total > 0) {
    const known = lights.filter((l) => typeof l.over_floor_mm === "number");
    const tooHigh = known.filter((l) => (l.over_floor_mm ?? 0) > total);
    out.push(result({
      key: "coord.light.height", check: "Свет: высота установки против высоты потолка", section: "geometry",
      status: tooHigh.length > 0 ? "conflict" : known.length > 0 ? "pass" : "unknown",
      objects: tooHigh.map((l) => l.site_id), fact: tooHigh.length > 0 ? mm(Math.max(...tooHigh.map((l) => l.over_floor_mm ?? 0))) : null,
      criterion: { op: "<=", value: total, unit: "mm" }, sources: ["model"],
      explanation: tooHigh.length > 0
        ? `Высота установки светильника (${Math.max(...tooHigh.map((l) => l.over_floor_mm ?? 0))} мм) выше высоты потолка ${total} мм.`
        : known.length > 0
          ? `Высоты установки ${known.length} светил не выше ${total} мм (модель).`
          : "У светил модели нет высоты установки (over_floor) — проверка высот не выполняется.",
      needs: known.length > 0 ? [] : ["высоты установки светил (over_floor) или отметки потолка"],
    }));
  }
  return out;
}

function climateChecks(cm: CompactModel, profile: CoordinationProfile): AuditResult[] {
  const out: AuditResult[] = [];
  const units = cm.items.filter((it) => isConditioner(it) && !it.demount);
  const c = profile.climate ?? {};
  for (const u of units) {
    const label = `${u.name} ${u.site_id}`;
    // дренаж: труба кондиционера, подключённая к блоку
    const drainPipes = cm.pipes_conditioner;
    const connected = drainPipes.filter((p) => p.connected.includes(u.site_id));
    out.push(result({
      key: `coord.climate.${u.site_id}.drain`, check: `Климат: дренаж ${label}`, section: "geometry",
      status: connected.length > 0 ? "pass" : drainPipes.length > 0 ? "conflict" : "unknown",
      objects: [u.site_id], sources: ["model"],
      explanation: connected.length > 0
        ? `Дренажная труба подключена: ${connected.map((p) => p.site_id).join(", ")}. Уклон и трасса — инженер.`
        : drainPipes.length > 0
          ? `Дренажные трубы на плане есть (${drainPipes.length}), но к блоку ${label} не подключены.`
          : "Дренажных труб кондиционеров на плане нет — отсутствие не доказано (лист может быть не нарисован).",
      needs: connected.length > 0 ? [] : drainPipes.length > 0 ? [] : ["дренажная трасса кондиционера на плане"],
    }));
    // питание
    if (c.socket_radius_mm === undefined) {
      out.push(result({
        key: `coord.climate.${u.site_id}.power`, check: `Климат: питание ${label}`, section: "geometry", status: "unknown",
        objects: [u.site_id], sources: ["model"],
        explanation: `Радиус поиска розетки не задан в профиле (${profile.id}.climate.socket_radius_mm).`,
        needs: ["радиус поиска розетки кондиционера (мм) — профиль сценария"],
      }));
    } else {
      const r = connectionNear(cm, u, c.socket_radius_mm, "socket");
      out.push(result({
        key: `coord.climate.${u.site_id}.power`, check: `Климат: питание ${label}`, section: "geometry",
        status: r.found ? "pass" : r.anyInModel ? "conflict" : "unknown",
        objects: [u.site_id, ...(r.source_id ? [r.source_id] : [])],
        fact: r.found && r.distance_mm !== null ? mm(r.distance_mm) : null,
        criterion: { op: "<=", value: c.socket_radius_mm, unit: "mm" },
        sources: ["model", `profile:${profile.id}`],
        explanation: r.found
          ? `Розетка в радиусе ${c.socket_radius_mm} мм: ${r.found}, измеренное расстояние ${Math.round(r.distance_mm ?? 0)} мм.`
          : r.anyInModel
            ? `Розеток нет в радиусе ${c.socket_radius_mm} мм от ${label}.`
            : "Розеток на листе электрики нет — отсутствие не доказано.",
        needs: r.found ? [] : r.anyInModel ? [] : ["розетки на листе электрики"],
      }));
    }
    // доступ к сервису — всегда ручная сверка
    out.push(result({
      key: `coord.climate.${u.site_id}.service`, check: `Климат: доступ к сервису ${label}`, section: "manual",
      status: "unknown", objects: [u.site_id], sources: ["model"],
      explanation: `Доступ к блоку ${label} для обслуживания (фильтры, фреоновая трасса) на плане не доказывается — ручная сверка.`,
      needs: ["подтвердить доступ к сервису внутреннего блока по месту"],
    }));
  }
  return out;
}

/** Чистовые уровни ↔ пороги: перепад отметок ЧП соседних (через дверь) помещений. */
function floorLevelChecks(model: unknown, profile: CoordinationProfile, survey: SurveyRecord | null): AuditResult[] {
  const out: AuditResult[] = [];
  const maxDiff = profile.floor_levels?.max_diff_mm;
  if (maxDiff === undefined) {
    out.push(result({
      key: "coord.floor_levels.thresholds", check: "Чистовые уровни: перепад между соседними помещениями", section: "geometry",
      status: "unknown", objects: [], sources: ["model"],
      explanation: `Допустимый перепад чистого пола не задан в профиле (${profile.id}.floor_levels.max_diff_mm) — проверка не выполняется.`,
      needs: ["допустимый перепад ЧП через порог (мм) — профиль сценария"],
    }));
    return out;
  }
  // отметки ЧП из обмера (kind finish_floor_level, element — id комнаты rooms2);
  // несколько чистовых отметок одной комнаты — сверка между ними: противоречие →
  // «нет данных» с запросом, порядок записей вывод не определяет
  const levels = new Map<string, number[]>();
  if (survey) {
    for (const e of survey.entries) {
      if (e.kind === "finish_floor_level" && e.state === "finish") {
        const list = levels.get(e.element) ?? [];
        list.push(e.value_mm);
        levels.set(e.element, list);
      }
    }
  }
  // соседства — по СЫРОЙ модели (см): стены и полигоны комнат в одних единицах.
  // Соседство определяется ГЕОМЕТРИЧЕСКИ у конкретного проёма (ревью 469 №11):
  // дверь на стене задаёт пролёт по оси; комнаты — по сторонам стены с учётом
  // толщины, чьи рёбра перекрывают пролёт двери. Ребро комнаты должно лежать
  // в полосе толщины стены (до грани): зазор между гранью и контуром комнаты
  // исключает пару (ревью 473 №11 — добавочный запас не маскирует зазор).
  const m = model as Model;
  const rooms2 = (m.rooms2 ?? {}) as Record<string, { polygon?: Array<{ x: number; y: number }>; zones?: Array<{ name?: string }> }>;
  const roomName = (id: string): string => rooms2[id]?.zones?.[0]?.name ?? id;
  const polygons = roomPolygons(m); // roomId (raw), polygon (см)
  type Wall = { p1: { x: number; y: number }; p2: { x: number; y: number }; depth?: number; holes?: Record<string, { type?: unknown; pc?: { x: number; y: number }; width?: number }> };
  const walls = Object.values(m.walls ?? {}) as Wall[];
  type Pair = { ra: string; rb: string; door: string };
  const pairs: Pair[] = [];
  const unresolvedDoors: string[] = [];
  let doorCount = 0;
  for (const w of walls) {
    const doors = Object.entries(w.holes ?? {}).filter(([, h]) => KIND_BY_HOLE_TYPE[String(h.type)]?.group === "doors");
    if (doors.length === 0) continue;
    const dx = w.p2.x - w.p1.x;
    const dy = w.p2.y - w.p1.y;
    const len = Math.hypot(dx, dy) || 1;
    const ux = dx / len;
    const uy = dy / len;
    // нормаль стены: сторона комнаты = знак проекции на нормаль
    const nx = -uy;
    const ny = ux;
    // ребро комнаты лежит на стене: расстояние до оси в пределах толщины
    // (внутренняя грань на depth/2) плюс допуск распознавания 5 мм. Добавочный
    // запас больше НЕ используется (ревью 473 №11): зазор между гранью стены и
    // контуром комнаты — помещение не примыкает к проёму, пара не собирается
    const lineTol = (w.depth ?? 0) / 2 + 0.5;
    const proj = (p: { x: number; y: number }): number => (p.x - w.p1.x) * ux + (p.y - w.p1.y) * uy;
    const distToLine = (p: { x: number; y: number }): number => Math.abs(-(p.x - w.p1.x) * uy + (p.y - w.p1.y) * ux);
    type Side = { room: string; from: number; to: number };
    const sides: { neg: Side[]; pos: Side[] } = { neg: [], pos: [] };
    for (const r of polygons) {
      if (!r.roomId) continue;
      // сторона комнаты — по центроиду контура (общее ребро двух комнат лежит
      // на оси стены, знак по ребру не различает стороны)
      const cx = r.polygon.reduce((s, p) => s + p.x, 0) / r.polygon.length;
      const cy = r.polygon.reduce((s, p) => s + p.y, 0) / r.polygon.length;
      const roomSide = (cx - w.p1.x) * nx + (cy - w.p1.y) * ny > 0 ? "pos" : "neg";
      for (let i = 0; i < r.polygon.length; i++) {
        const p = r.polygon[i]!;
        const q = r.polygon[(i + 1) % r.polygon.length]!;
        // оба конца ребра на линии стены (частичное совпадение с длинной
        // стеной достаточно: перекрытие интервалов, не равенство концов)
        if (distToLine(p) > lineTol || distToLine(q) > lineTol) continue;
        const a = Math.min(proj(p), proj(q));
        const b = Math.max(proj(p), proj(q));
        (roomSide === "pos" ? sides.pos : sides.neg).push({ room: r.roomId, from: a, to: b });
      }
    }
    for (const [holeId, h] of doors) {
      doorCount++;
      // пролёт двери по оси стены (центр проёма ± половина ширины)
      const c = h.pc ? proj(h.pc) : (proj(w.p1) + proj(w.p2)) / 2;
      const half = (h.width ?? 0) / 2;
      const spanA = c - half;
      const spanB = c + half;
      const covers = (s: Side): boolean => s.from < spanB && s.to > spanA;
      const posRooms = [...new Set(sides.pos.filter(covers).map((s) => s.room))];
      const negRooms = [...new Set(sides.neg.filter(covers).map((s) => s.room))];
      if (posRooms.length === 1 && negRooms.length === 1 && posRooms[0] !== negRooms[0]) {
        const [ra, rb] = [posRooms[0]!, negRooms[0]!].sort();
        if (!pairs.some((p) => p.ra === ra! && p.rb === rb!)) pairs.push({ ra: ra!, rb: rb!, door: holeId });
      } else {
        // соседей проёма однозначно определить не удалось — «нет данных»
        unresolvedDoors.push(holeId);
      }
    }
  }
  if (doorCount === 0) {
    out.push(result({
      key: "coord.floor_levels.thresholds", check: "Чистовые уровни: перепад между соседними помещениями", section: "geometry",
      status: "not_applicable", objects: [], sources: ["model"],
      explanation: "Дверных проёмов между распознанными помещениями в модели нет — перепады не проверяются.",
    }));
    return out;
  }
  for (const door of unresolvedDoors) {
    out.push(result({
      key: `coord.floor_levels.door.${door}`, check: `Чистовые уровни: соседи дверного проёма ${door}`, section: "manual",
      status: "unknown", objects: [door], sources: ["model"],
      explanation: `Соседние помещения проёма ${door} не определены однозначно по геометрии (стороны стены, толщина, контуры комнат) — перепад через порог не вычисляется.`,
      needs: [`подтвердить помещения по обе стороны проёма ${door} (контур комнаты или обмер)`],
    }));
  }
  for (const { ra, rb } of pairs) {
    const key = `${ra}|${rb}`;
    const valuesOf = (id: string): { value: number } | { conflict: number[] } | null => {
      const list = levels.get(id);
      if (!list || list.length === 0) return null;
      const min = Math.min(...list);
      const max = Math.max(...list);
      return min === max ? { value: min } : { conflict: list };
    };
    const a = ra !== undefined ? valuesOf(ra) : null;
    const b = rb !== undefined ? valuesOf(rb) : null;
    const label = (id: string | undefined): string => (id ? roomName(id) : "?");
    const conflictEntries = [a, b].filter((x): x is { conflict: number[] } => x !== null && "conflict" in x);
    if (conflictEntries.length > 0) {
      out.push(result({
        key: `coord.floor_levels.${key}`, check: `Перепад ЧП: ${label(ra)} ↔ ${label(rb)}`, section: "manual",
        status: "unknown", objects: [ra!, rb!], sources: ["survey"],
        explanation: `Чистовые отметки ЧП противоречат друг другу (${conflictEntries.map((x) => x.conflict.join(" / ")).join("; ")} мм) — перепад через порог не вычисляется до согласования.`,
        needs: ["согласовать записи finish_floor_level: оставить подтверждённую отметку или перемерить"],
      }));
      continue;
    }
    const la = a !== null && "value" in a ? a.value : undefined;
    const lb = b !== null && "value" in b ? b.value : undefined;
    if (la === undefined || lb === undefined) {
      const missing = [la === undefined ? ra : null, lb === undefined ? rb : null].filter(Boolean) as string[];
      out.push(result({
        key: `coord.floor_levels.${key}`, check: `Перепад ЧП: ${label(ra)} ↔ ${label(rb)}`, section: "manual",
        status: "unknown", objects: [ra!, rb!],
        sources: [...(la !== undefined ? ["survey"] : []), ...(lb !== undefined ? ["survey"] : [])],
        explanation: `Отметка чистового пола не задана: ${missing.map((m2) => label(m2)).join(", ")} — перепад через порог не вычисляется.`,
        needs: missing.map((m2) => `отметка ЧП помещения ${label(m2)} (kind finish_floor_level, element — id комнаты, state finish)`),
      }));
      continue;
    }
    const diff = Math.abs(la - lb);
    out.push(result({
      key: `coord.floor_levels.${key}`, check: `Перепад ЧП: ${label(ra)} ↔ ${label(rb)}`, section: "geometry",
      status: diff > maxDiff ? "conflict" : "pass", objects: [ra!, rb!], fact: mm(diff),
      criterion: { op: "<=", value: maxDiff, unit: "mm" }, sources: ["survey", `profile:${profile.id}`],
      explanation: `Отметки ЧП ${la} и ${lb} мм, перепад ${Math.round(diff)} мм; допустимо ≤ ${maxDiff} мм.`,
    }));
  }
  return out;
}

export type CoordinationReport = {
  read_only: true;
  units: { model: "cm"; report: "mm" };
  profile: { id: string; label: string };
  results: AuditResult[];
  summary: Record<AuditStatus, number>;
};

/**
 * Проверки межлистовой координации. Только чтение: модель не мутирует,
 * на сайт не ходит. Пороги — только из профиля.
 */
export function coordinationCheck(input: { model: unknown; profile: unknown; survey?: unknown }): CoordinationReport {
  const root = input.model !== null && typeof input.model === "object" && !Array.isArray(input.model)
    ? (input.model as Record<string, unknown>)
    : null;
  if (!root) throw new McpError("INVALID_ARGUMENT", "coordination_check: ожидается сырая модель редактора (walls, items; единицы — см)");
  // ревью 469 №8: после проверки схемы — штатная нормализация toModel:
  // у старых моделей коллекции (walls, items, …) могут быть опущены
  // (parseModelImport это допускает) — без нормализации Object.values(model.walls)
  // падает с TypeError. Тот же путь компактизации — у variant_compare.
  const model = toModel(auditModelInput(root["model"] ?? root) as Record<string, unknown>);
  const profile = validateCoordinationProfile(input.profile);
  const survey = input.survey === undefined || input.survey === null ? null : validateSurvey(input.survey);
  const cm = compactModel(model);
  const results = [
    ...applianceChecks(cm, profile),
    ...furnitureChecks(cm, profile),
    ...lightChecks(cm, profile),
    ...climateChecks(cm, profile),
    ...floorLevelChecks(model, profile, survey),
  ];
  const summary: Record<AuditStatus, number> = { pass: 0, conflict: 0, unknown: 0, not_applicable: 0 };
  for (const r of results) summary[r.status]++;
  return {
    read_only: true,
    units: { model: "cm", report: "mm" },
    profile: { id: profile.id, label: profile.label ?? profile.id },
    results,
    summary,
  };
}
