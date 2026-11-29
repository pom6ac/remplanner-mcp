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
import type { Model } from "../model/types.ts";
import { pointInPolygon } from "../model/geometry.ts";
import { roomPolygons } from "../model/rooms.ts";
import { KIND_BY_HOLE_TYPE } from "../model/openings.ts";
import { framePoly, type Frame, type Poly } from "./geometry.ts";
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

const RE_SOCKET = /socket|розетк/i;
const RE_SWITCH = /switch|выключ/i;
const RE_HATCH = /hatch|ревиз|люк/i;
const RE_DRAIN_SOURCE = /waterspot|drain|siphon|kanal|слив/i;
const RE_WATER_SOURCE = /waterspot|water_|коллектор|гребенк/i;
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

/** Предмет-мебель: не техника, не электрика/свет/вода, с габаритами. */
function isFurnitureItem(it: CompactItem): boolean {
  if (!(it.width_mm > 0 && it.depth_mm > 0)) return false;
  if (/socket|switch|light|lamp|spot|wire|cable|led|chandelier|track|strip|sconce|thermostat/i.test(it.name)) return false;
  if (applianceKindOf(it) !== null || isConditioner(it)) return false;
  if (/waterspot|water_|radiator|boiler|warm/i.test(it.name)) return false;
  return true;
}

function frameOf(it: CompactItem): Frame {
  return { cx: it.x_mm, cy: it.y_mm, angleDeg: it.angle_deg ?? 0, hw: it.width_mm / 2, hd: it.depth_mm / 2 };
}

/** Точки розеток/выключателей: предметы + под-розетки групп. */
function socketPoints(cm: CompactModel): Array<{ x: number; y: number; name: string; site_id: string; kind: "socket" | "switch" }> {
  const out: Array<{ x: number; y: number; name: string; site_id: string; kind: "socket" | "switch" }> = [];
  for (const it of cm.items) {
    if (RE_SWITCH.test(it.name)) out.push({ x: it.x_mm, y: it.y_mm, name: it.name, site_id: it.site_id, kind: "switch" });
    else if (RE_SOCKET.test(it.name)) out.push({ x: it.x_mm, y: it.y_mm, name: it.name, site_id: it.site_id, kind: "socket" });
    for (const sub of it.socket_group ?? []) {
      if (RE_SWITCH.test(sub.name)) out.push({ x: sub.x_mm, y: sub.y_mm, name: sub.name, site_id: `${it.site_id}/${sub.id}`, kind: "switch" });
      else if (RE_SOCKET.test(sub.name)) out.push({ x: sub.x_mm, y: sub.y_mm, name: sub.name, site_id: `${it.site_id}/${sub.id}`, kind: "socket" });
    }
  }
  return out;
}

/** Наличие сущности типа где-либо в модели (для различия «конфликт»/«не нарисовано»). */
const hasAny = (cm: CompactModel, re: RegExp): boolean => cm.items.some((it) => re.test(it.name));

/** Источники воды/слива в радиусе: точки, трубы с подключением прибора, приборы-соседи. */
function connectionNear(
  cm: CompactModel,
  app: CompactItem,
  radius: number,
  what: "water" | "drain" | "socket" | "conditioner_drain",
): { found: string | null; anyInModel: boolean } {
  let anyInModel = false;
  const near = (x: number, y: number): boolean => Math.hypot(x - app.x_mm, y - app.y_mm) <= radius;
  if (what === "socket") {
    for (const s of socketPoints(cm)) {
      anyInModel = true;
      if (near(s.x, s.y)) return { found: `${s.kind} ${s.site_id}`, anyInModel: true };
    }
    return { found: null, anyInModel };
  }
  const sourceRe = what === "drain" ? RE_DRAIN_SOURCE : what === "conditioner_drain" ? /conditioner_drainage/ : RE_WATER_SOURCE;
  for (const it of cm.items) {
    if (it.site_id === app.site_id) continue;
    if (sourceRe.test(it.name)) {
      anyInModel = true;
      if (near(it.x_mm, it.y_mm)) return { found: `${it.name} ${it.site_id}`, anyInModel: true };
    }
  }
  for (const p of cm.pipes) {
    const pipeRe =
      what === "drain" ? /drainage_pipe/ : what === "conditioner_drain" ? /conditioner_drainage/ : /water_pipe|water_hot_pipe/;
    if (!pipeRe.test(p.type)) continue;
    anyInModel = true;
    if (p.connected.includes(app.site_id)) return { found: `труба ${p.type} ${p.site_id} (подключена)`, anyInModel: true };
    const mid = { x: (p.from[0]! + p.to[0]!) / 2, y: (p.from[1]! + p.to[1]!) / 2 };
    if (near(mid.x, mid.y)) return { found: `труба ${p.type} ${p.site_id} (в радиусе)`, anyInModel: true };
  }
  if (what !== "conditioner_drain") {
    // прибор-сосед с нужным подключением (мойка рядом — слив/вода рядом)
    const neighborRe = what === "drain" ? /sink|мойк/i : /sink|washer|boiler|water_/i;
    for (const it of cm.items) {
      if (it.site_id === app.site_id) continue;
      if (neighborRe.test(it.name)) {
        anyInModel = true;
        if (near(it.x_mm, it.y_mm)) return { found: `${it.name} ${it.site_id} (в радиусе)`, anyInModel: true };
      }
    }
  }
  return { found: null, anyInModel };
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
        objects: [app.site_id], fact: mm(radiusSocket), criterion: { op: "<=", value: radiusSocket, unit: "mm" },
        sources: ["model", `profile:${profile.id}`],
        explanation: r.found
          ? `Розетка в радиусе ${radiusSocket} мм: ${r.found}. Высота и доступ — ручная сверка в разрезе.`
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
        out.push(result({
          key: `coord.appliance.${app.site_id}.${c.key}`, check: `Техника: ${c.title} ${label}`, section: "geometry",
          status: r.found ? "pass" : r.anyInModel ? "conflict" : "unknown",
          objects: [app.site_id], fact: mm(c.radius), criterion: { op: "<=", value: c.radius, unit: "mm" },
          sources: ["model", `profile:${profile.id}`],
          explanation: r.found
            ? `«${c.title}» в радиусе ${c.radius} мм: ${r.found}.`
            : r.anyInModel
              ? `«${c.title}» не найден в радиусе ${c.radius} мм от ${label}.`
              : `На плане нет ни одного источника «${c.title}» — отсутствие не доказано (лист воды/канализации может быть не нарисован).`,
          needs: r.found || r.anyInModel ? [] : ["точки воды/канализации на плане или подтверждение, что лист полный"],
        }));
      }
    }
  }
  return out;
}

function furnitureChecks(cm: CompactModel, profile: CoordinationProfile): AuditResult[] {
  const out: AuditResult[] = [];
  const margin = profile.furniture?.overlap_margin_mm ?? 0;
  const points = socketPoints(cm);
  const hatches = cm.items.filter((it) => RE_HATCH.test(it.name) && !it.demount);
  const furniture = cm.items.filter(isFurnitureItem);
  // розетки/выключатели: перекрытые — ручная сверка в разрезе
  let clear = 0;
  for (const s of points) {
    const blocker = furniture.find((f) => {
      const poly = framePoly(frameOf(f));
      return pointInPolyExpanded(poly, s, margin);
    });
    if (blocker) {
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
  if (points.length > 0) {
    out.push(result({
      key: "coord.furniture.sockets_clear", check: "Мебель: розетки и выключатели вне контуров мебели", section: "manual",
      status: "pass", objects: [], sources: ["model"],
      explanation: `На виде сверху не перекрыты мебелью ${clear} из ${points.length} точек (запас ${margin} мм); перекрытые перечислены отдельными записями unknown.`,
    }));
  } else {
    out.push(result({
      key: "coord.furniture.sockets_clear", check: "Мебель: розетки и выключатели вне контуров мебели", section: "manual",
      status: "unknown", objects: [], sources: ["model"],
      explanation: "На листе электрики нет розеток и выключателей — сверка с мебелью невозможна.",
      needs: ["розетки и выключатели на плане или подтверждение, что лист полный"],
    }));
  }
  // ревизионные люки
  if (hatches.length === 0) {
    out.push(result({
      key: "coord.furniture.hatches", check: "Мебель: ревизионные люки", section: "manual",
      status: "not_applicable", objects: [], sources: ["model"],
      explanation: "Предметов-люков в модели нет (тип «ревизионный люк» в стене редактором не найден — проверяются только люки в полу, floor_hatch); сверка не выполняется.",
    }));
  } else {
    for (const h of hatches) {
      const blocker = furniture.find((f) => pointInPolyExpanded(framePoly(frameOf(f)), { x: h.x_mm, y: h.y_mm }, margin));
      out.push(result({
        key: `coord.furniture.hatch.${h.site_id}`, check: `Мебель над люком ${h.name} ${h.site_id}`, section: "manual",
        status: blocker ? "unknown" : "pass", objects: blocker ? [blocker.site_id, h.site_id] : [h.site_id], sources: ["model"],
        explanation: blocker
          ? `Люк ${h.site_id} под контуром ${blocker.name} ${blocker.site_id} на виде сверху — ручная сверка в разрезе.`
          : `Люк ${h.site_id} не перекрыт мебелью на виде сверху.`,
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
  for (const s of [...cm.led_strips, ...cm.stripes_light, ...cm.line_strips]) {
    lights.push({ label: `линия света ${s.type}`, site_id: s.site_id, x: (s.from[0]! + s.to[0]!) / 2, y: (s.from[1]! + s.to[1]!) / 2 });
  }
  let overlaps = 0;
  for (const l of lights) {
    const hit = rigelPolys.findIndex((poly) => pointInPolygon(poly as never, { x: l.x, y: l.y } as never));
    if (hit >= 0) {
      overlaps++;
      out.push(result({
        key: `coord.light.rigel.${l.site_id}`, check: `Свет на потолочной закладной ${rigels[hit]!.site_id}`, section: "manual",
        status: "unknown", objects: [l.site_id, rigels[hit]!.site_id], sources: ["model"],
        explanation: `Светило ${l.label} ${l.site_id} внутри полосы закладной ${rigels[hit]!.site_id} на виде сверху — ручная сверка в разрезе (отметки потолка и светильника).`,
        needs: ["отметки закладной и светильника — ручная сверка в разрезе"],
      }));
    }
  }
  if (rigels.length > 0) {
    out.push(result({
      key: "coord.light.rigels_clear", check: "Свет: пересечения с потолочными закладными", section: "manual",
      status: "pass", objects: [], sources: ["model"],
      explanation: `Закладных: ${rigels.length}; пересечений на виде сверху: ${overlaps} (пересечения перечислены отдельными записями unknown).`,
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
        objects: [u.site_id], fact: mm(c.socket_radius_mm), criterion: { op: "<=", value: c.socket_radius_mm, unit: "mm" },
        sources: ["model", `profile:${profile.id}`],
        explanation: r.found ? `Розетка в радиусе ${c.socket_radius_mm} мм: ${r.found}.` : r.anyInModel ? `Розеток нет в радиусе ${c.socket_radius_mm} мм от ${label}.` : "Розеток на листе электрики нет — отсутствие не доказано.",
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
  // соседства — по СЫРОЙ модели (см): стены и полигоны комнат в одних единицах;
  // смежные помещения — чьи рёбра контура лежат на одной стене с дверью
  const m = model as Model;
  const rooms2 = (m.rooms2 ?? {}) as Record<string, { polygon?: Array<{ x: number; y: number }>; zones?: Array<{ name?: string }> }>;
  const roomName = (id: string): string => rooms2[id]?.zones?.[0]?.name ?? id;
  const polygons = roomPolygons(m); // roomId (raw), polygon (см)
  const pairs = new Set<string>();
  for (const w of Object.values(m.walls)) {
    const hasDoor = Object.values(w.holes ?? {}).some((h) => KIND_BY_HOLE_TYPE[String(h.type)]?.group === "doors");
    if (!hasDoor) continue;
    const edgeRooms: string[] = [];
    for (const r of polygons) {
      const onWall = (r.polygon as Array<{ x: number; y: number }>).some((p, i, arr) => {
        const q = arr[(i + 1) % arr.length]!;
        const near = (a: { x: number; y: number }, b: { x: number; y: number }): boolean =>
          Math.hypot(a.x - b.x, a.y - b.y) <= 10; // 10 см — допуск совпадения ребра со стеной
        const w1 = w.p1 as { x: number; y: number };
        const w2 = w.p2 as { x: number; y: number };
        return (near(p, w1) && near(q, w2)) || (near(p, w2) && near(q, w1));
      });
      if (onWall && r.roomId) edgeRooms.push(r.roomId);
    }
    for (let i = 0; i < edgeRooms.length; i++) {
      for (let j = i + 1; j < edgeRooms.length; j++) {
        pairs.add([edgeRooms[i]!, edgeRooms[j]!].sort().join("|"));
      }
    }
  }
  if (pairs.size === 0) {
    out.push(result({
      key: "coord.floor_levels.thresholds", check: "Чистовые уровни: перепад между соседними помещениями", section: "geometry",
      status: "not_applicable", objects: [], sources: ["model"],
      explanation: "Дверных проёмов между распознанными помещениями в модели нет — перепады не проверяются.",
    }));
    return out;
  }
  for (const key of pairs) {
    const [ra, rb] = key.split("|");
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
  const model = auditModelInput(root["model"] ?? root);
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
