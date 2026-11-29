// Аудит планировки только для чтения (этап 451, P0): кухня и санузел.
// Вход — сырая модель (см), запись обмеров (мм), профили сценариев (мм).
// Геометрия берётся из компактного представления MCP (compactModel: см → мм),
// параллельной геометрии модуль не строит. Модель не мутирует: работа идёт
// по structuredClone входа.
import { compactModel, type CompactItem, type CompactModel, type CompactPipe } from "../model/compact.ts";
import type { Model } from "../model/types.ts";
import { pointInPolygon } from "../model/geometry.ts";
import { roomPolygons } from "../model/rooms.ts";
import { McpError } from "../errors.ts";
import { clearanceAhead, doorZone, framePoly, sideAxes, toLocal, wallPoly, type Frame, type Poly } from "./geometry.ts";
import { auditModelInput } from "./model-input.ts";
import { validateScenarios, validateSurvey } from "./validate.ts";
import {
  SKILL_STATUS,
  type AuditInput, type AuditReport, type AuditResult, type AuditSection, type AuditStatus,
  type ComparisonRow, type Criterion, type InventoryEntry, type ItemRole, type Quantity,
  type ScenarioProfile, type Side, type SurveyChairPosition, type SurveyDimension, type SurveyDoorSwing,
  type SurveyElevation, type SurveyEngineerParam, type SurveyEntry, type SurveyFinishFloor,
  type SurveyRecord, type SurveyRevisionAccess, type SurveyRouteLength,
} from "./types.ts";

// ---------------------------------------------------------------- роли предметов

/**
 * Распознавание роли по имени каталога. Это не норма, а словарь имён; имя
 * не распознано — роль задаётся в survey.roles. Игрушки, витрины, торговое
 * и медицинское оборудование не считаются бытовыми приборами.
 */
const ROLE_PATTERNS: Array<[ItemRole, RegExp]> = [
  ["ignore", /^(toy_|kid_|baby_)|showcase|technological|medical|dental|barber|tattoo|massage|veterinary|operating|carpentry|welding|sales_|refrigerated_table|refrigerating_shelves/],
  ["dishwasher", /dishwasher/],
  ["fridge", /refrigerator|fridge/],
  ["oven", /^oven|_oven$|built_in_oven/],
  ["washer", /washing_machine|^washer/],
  ["chair", /chair|stool/],
  ["table", /table/],
  ["toilet", /toilet|unitaz|^wc$|bidet/],
  ["bath", /bath(tub)?$|_bath|bathtub/],
  ["shower", /^shower|shower_pan|shower_tray|shower_ladder/],
  ["sink", /sink|washbasin/],
  ["riser", /^water_column_|^drainage_column$|^water$/],
  ["waterspot", /^waterspot/],
];

/** Предметы, не являющиеся препятствием на полу (точки на стене/потолке). */
const NON_OBSTACLE = /socket|switch|light|lamp|spot|wire|cable|led|chandelier|track|strip|sconce|fan$|thermostat/;

const DRAIN_FIXTURES: ItemRole[] = ["toilet", "sink", "bath", "shower", "washer", "dishwasher"];

function roleOf(item: CompactItem, survey: SurveyRecord): ItemRole | null {
  const explicit = survey.roles?.[item.site_id];
  if (explicit) return explicit;
  for (const [role, re] of ROLE_PATTERNS) if (re.test(item.name)) return role === "ignore" ? null : role;
  return null;
}

// ---------------------------------------------------------------- комнаты

const KITCHEN_NAME = /кухн|kitchen/i;
const BATH_NAME = /сануз|с\/у|ванн|туалет|уборн|bath|wc/i;

function roomName(model: Model, rid: string): string | null {
  const r = (model.rooms2 as Record<string, { zones?: Array<{ name?: string }>; name?: string }> | undefined)?.[rid];
  return r?.zones?.[0]?.name ?? r?.name ?? null;
}

function detectRooms(model: Model, survey: SurveyRecord): { kitchen: string[]; bathroom: string[] } {
  const ids = Object.keys((model.rooms2 as Record<string, unknown> | undefined) ?? {});
  const byName = (re: RegExp): string[] => ids.filter((id) => re.test(roomName(model, id) ?? ""));
  return {
    kitchen: survey.rooms?.kitchen ?? byName(KITCHEN_NAME),
    bathroom: survey.rooms?.bathroom ?? byName(BATH_NAME),
  };
}

// ---------------------------------------------------------------- результаты

type Draft = Omit<AuditResult, "skill_status" | "needs" | "fact" | "criterion" | "room" | "objects" | "sources"> & {
  needs?: string[]; fact?: Quantity | null; criterion?: Criterion | null; room?: string | null;
  objects?: string[]; sources?: string[];
};

function result(d: Draft): AuditResult {
  return {
    key: d.key,
    scenario: d.scenario,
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

function entriesOf<K extends SurveyEntry["kind"]>(survey: SurveyRecord, kind: K, element?: string): Array<Extract<SurveyEntry, { kind: K }>> {
  return survey.entries.filter((e): e is Extract<SurveyEntry, { kind: K }> => e.kind === kind && (element === undefined || e.element === element));
}

function frameOf(it: CompactItem): Frame {
  return { cx: it.x_mm, cy: it.y_mm, angleDeg: it.angle_deg ?? 0, hw: it.width_mm / 2, hd: it.depth_mm / 2 };
}

// ---------------------------------------------------------------- кухня

type Obstacle = { id: string; poly: Poly; what: string };

function staticObstacles(cm: CompactModel, exclude: Set<string>, survey: SurveyRecord): Obstacle[] {
  const out: Obstacle[] = [];
  for (const w of cm.walls) {
    if (w.demount) continue;
    out.push({ id: w.site_id, poly: wallPoly(w.from, w.to, w.thickness_mm), what: `стена ${w.site_id}` });
  }
  for (const it of cm.items) {
    if (exclude.has(it.site_id) || it.demount) continue;
    if (survey.roles?.[it.site_id] === "ignore") continue;
    if (NON_OBSTACLE.test(it.name)) continue;
    if (!(it.width_mm > 0 && it.depth_mm > 0)) continue;
    out.push({ id: it.site_id, poly: framePoly(frameOf(it)), what: `предмет ${it.name} ${it.site_id}` });
  }
  for (const p of cm.pillars) {
    out.push({ id: p.site_id, poly: framePoly({ cx: p.x_mm, cy: p.y_mm, angleDeg: p.angle_deg, hw: p.width_mm / 2, hd: p.depth_mm / 2 }), what: `колонна ${p.site_id}` });
  }
  return out;
}

/** Минимальный просвет за выдвинутым стулом до препятствий. null — препятствий нет в направлении прохода. */
function passageClearance(table: CompactItem, side: Side, pullout: number, obstacles: Obstacle[], band?: { from: number; to: number }): { clearance: number; limit: Obstacle } | null {
  const ax = sideAxes(frameOf(table), side);
  const edge = ax.face + pullout;
  let best: { clearance: number; limit: Obstacle } | null = null;
  for (const o of obstacles) {
    const c = clearanceAhead(ax, edge, o.poly, band);
    if (c === null) continue;
    if (!best || c < best.clearance) best = { clearance: c, limit: o };
  }
  return best;
}

/**
 * Полосы прохода за стулом (этап 458, ревью №1): положение стула из обмера
 * (chair_position) — авторитетно; иначе — по стульям модели у этой стороны;
 * нет ни того ни другого — вся грань стола (прежнее поведение).
 */
type Band = { band?: { from: number; to: number }; label: string; source?: string };

function chairBands(table: CompactItem, side: Side, ownChairs: CompactItem[], survey: SurveyRecord): Band[] {
  const cp = (entriesOf(survey, "chair_position", table.site_id) as SurveyChairPosition[]).find((e) => e.side === side);
  if (cp) {
    return [{
      band: { from: cp.offset_mm - cp.seat_width_mm / 2, to: cp.offset_mm + cp.seat_width_mm / 2 },
      label: "боковое положение стула из обмера", source: `survey:${cp.id}`,
    }];
  }
  if (ownChairs.length === 0) return [{ label: "вся грань стола (положение стула не задано)" }];
  const ax = sideAxes(frameOf(table), side);
  return ownChairs.map((c) => {
    const poly = framePoly(frameOf(c));
    let lo = Infinity;
    let hi = -Infinity;
    for (const p of poly) {
      const l = ax.project(p).lat;
      lo = Math.min(lo, l);
      hi = Math.max(hi, l);
    }
    return { band: { from: lo, to: hi }, label: `стул ${c.site_id} (модель)` };
  });
}

/** Худший просвет по всем полосам стула. null — во всех полосах препятствий нет. */
function worstClearance(table: CompactItem, side: Side, pull: number, obstacles: Obstacle[], bands: Band[]): { clearance: number; limit: Obstacle; bandLabel: string; bandSource?: string } | null {
  const ax = sideAxes(frameOf(table), side);
  const edge = ax.face + pull;
  let best: { clearance: number; limit: Obstacle; bandLabel: string; bandSource?: string } | null = null;
  for (const b of bands) {
    for (const o of obstacles) {
      const c = clearanceAhead(ax, edge, o.poly, b.band);
      if (c === null) continue;
      if (!best || c < best.clearance) best = { clearance: c, limit: o, bandLabel: b.label, bandSource: b.source };
    }
  }
  return best;
}

/**
 * Подтверждён ли чистовым обмером контур стола со стороны прохода (этап 458,
 * ревью №1 и №8). Релевантный размер: для сторон y± — глубина, для x± —
 * ширина. Чистовой обмер есть и противоречит модели (за сценарным допуском
 * kitchen.dimension_tolerance_mm) — статус прохода по модели не выдаётся:
 * «unknown» с сохранённой модельной оценкой. Допуск не задан в профиле —
 * тоже «unknown» (два профиля могут задать разные допуски одному замеру).
 */
function passageSurveyConfirm(table: CompactItem, side: Side, survey: SurveyRecord, sc: ScenarioProfile): { ok: true } | { ok: false; surveyId: string; explanation: string; needs: string[] } {
  const q: "width" | "depth" = side.startsWith("y") ? "depth" : "width";
  const dim = (entriesOf(survey, "dimension", table.site_id) as SurveyDimension[]).find((d) => d.quantity === q && d.state === "finish");
  if (!dim) return { ok: true };
  const model = q === "width" ? table.width_mm : table.depth_mm;
  const what = q === "width" ? "ширина" : "глубина";
  const tol = sc.kitchen?.dimension_tolerance_mm;
  if (tol === undefined) {
    return {
      ok: false, surveyId: dim.id,
      explanation: `Чистовой обмер ${what} стола ${dim.value_mm} мм (запись ${dim.id}) не сверен с модельными ${model} мм — сценарный допуск сравнения не задан.`,
      needs: [`сценарный допуск сравнения «модель ↔ чистовой обмер» (kitchen.dimension_tolerance_mm) в профиле «${sc.label}»`],
    };
  }
  if (Math.abs(model - dim.value_mm) <= tol) return { ok: true };
  return {
    ok: false, surveyId: dim.id,
    explanation: `Чистовой обмер ${what} стола ${dim.value_mm} мм (запись ${dim.id}) противоречит модели ${model} мм (допуск ${tol} мм): грань стола может быть смещена, оценка прохода по модели не подтверждена.`,
    needs: [`подтвердить контур стола ${table.site_id} (${what}): чистовой обмер или обновлённая модель`],
  };
}

function doorNeeds(app: CompactItem): string {
  return `створка ${app.name} ${app.site_id}: лицевая грань, ширина полотна (мм), тип (распашная/откидная), угол открывания, сторона навески — по паспорту или замеру`;
}

type DoorEval =
  | { kind: "ok"; polys: Array<{ hinge: string; poly: Poly }>; entry: SurveyDoorSwing }
  | { kind: "missing"; need: string };

function evalDoor(app: CompactItem, survey: SurveyRecord): DoorEval {
  const entry = entriesOf(survey, "door_swing", app.site_id)[0];
  if (!entry) return { kind: "missing", need: doorNeeds(app) };
  if (!(entry.leaf_mm > 0)) return { kind: "missing", need: `${doorNeeds(app)} (в записи ${entry.id} нет ширины полотна)` };
  const f = frameOf(app);
  if (entry.swing === "drop") return { kind: "ok", entry, polys: [{ hinge: "drop", poly: doorZone(f, entry.front, "drop", entry.leaf_mm, 0, "min") }] };
  const angle = entry.open_angle_deg;
  if (angle === undefined || !(angle > 0 && angle <= 180)) {
    return { kind: "missing", need: `угол открывания створки ${app.name} ${app.site_id} (запись ${entry.id}), 0–180°` };
  }
  const hinges: Array<"min" | "max"> = entry.hinge ? [entry.hinge] : ["min", "max"];
  return { kind: "ok", entry, polys: hinges.map((h) => ({ hinge: h, poly: doorZone(f, entry.front, "hinged", entry.leaf_mm, angle, h) })) };
}

function kitchenChecks(cm: CompactModel, survey: SurveyRecord, scenarios: ScenarioProfile[], rooms: string[], roomOf: Map<string, ItemRoomBinding>): { results: AuditResult[]; inventory: InventoryEntry[] } {
  const results: AuditResult[] = [];
  const inventory: InventoryEntry[] = [];

  // №5: без распознанной кухни область проверки молча не расширяется —
  // стол из любой комнаты не получает «прошло» для кухни
  if (rooms.length === 0) {
    for (const sc of scenarios) {
      results.push(result({
        key: "kitchen.room", scenario: sc.id, check: "Кухня: помещение", section: "manual", status: "unknown",
        sources: ["model"],
        explanation: "Кухня в модели не определена (по имени комнаты и survey.rooms.kitchen): проверять кухонные требования в произвольной комнате нельзя.",
        needs: ["указать кухню: survey.rooms.kitchen (id rooms2) или имя комнаты"],
      }));
    }
    return { results, inventory };
  }

  const roomLabel = (it: CompactItem): string | null => {
    const b = roomOf.get(it.site_id);
    if (!b) return null;
    if (b.declared && rooms.includes(b.declared)) return b.declared;
    return b.polygons.find((r) => rooms.includes(r)) ?? null;
  };
  const inKitchen = (it: CompactItem): boolean => rooms.some((r) => inRoom(roomOf.get(it.site_id), r));
  const roles = new Map(cm.items.map((it) => [it.site_id, roleOf(it, survey)]));
  const tables = cm.items.filter((it) => roles.get(it.site_id) === "table" && inKitchen(it));
  const chairs = cm.items.filter((it) => roles.get(it.site_id) === "chair");
  const appliances = cm.items.filter((it) => {
    const r = roles.get(it.site_id);
    return (r === "fridge" || r === "dishwasher" || r === "oven") && inKitchen(it);
  });
  for (const it of [...tables, ...appliances]) {
    inventory.push({
      room: roomLabel(it), role: roles.get(it.site_id)!, site_id: it.site_id, name: it.name,
      width_mm: it.width_mm, depth_mm: it.depth_mm, x_mm: it.x_mm, y_mm: it.y_mm, angle_deg: it.angle_deg,
    });
  }

  if (tables.length === 0) {
    for (const sc of scenarios) {
      results.push(result({
        key: "kitchen.table", scenario: sc.id, check: "Кухня: обеденный стол", section: "geometry", status: "unknown",
        room: rooms[0] ?? null, sources: ["model"],
        explanation: "Стол в модели не найден (по имени каталога и survey.roles); проход проверить нельзя. Наличие стола в модели — не прохождение проверки.",
        needs: ["указать стол: site_id предмета в survey.roles (роль table)", ...(rooms.length === 0 ? ["указать кухню: survey.rooms.kitchen или имя комнаты"] : [])],
      }));
    }
    return { results, inventory };
  }

  // №2: из препятствий исключается только текущий стол и его стулья (сценария);
  // чужие столы и стулья остаются препятствиями
  const isChairOf = (table: CompactItem, c: CompactItem): boolean => {
    const f = frameOf(table);
    const l = toLocal(f, { x: c.x_mm, y: c.y_mm });
    return Math.abs(l.x) <= f.hw + 400 && Math.abs(l.y) <= f.hd + 400;
  };

  for (const table of tables) {
    const room = roomLabel(table);
    // №2: препятствия — отдельно для каждого стола
    const own = new Set<string>([table.site_id, ...chairs.filter((c) => isChairOf(table, c)).map((c) => c.site_id)]);
    const base = staticObstacles(cm, own, survey);
    for (const sc of scenarios) {
      const k = sc.kitchen ?? {};
      const keyBase = `kitchen.passage.${table.site_id}`;
      const sides = k.chair_sides ?? [];
      const globalNeeds: string[] = [];
      if (k.min_passage_mm === undefined) globalNeeds.push(`требуемая ширина прохода (мм) в профиле «${sc.label}» (kitchen.min_passage_mm)`);
      if (k.chair_pullout_mm === undefined) globalNeeds.push(`вылет выдвинутого стула за край стола (мм) в профиле «${sc.label}» (kitchen.chair_pullout_mm)`);
      // №5: каждая запрошенная створка сверяется с найденной техникой кухни;
      // пропавшая — не «не применимо», а unknown с запросом
      for (const id of k.open_doors ?? []) {
        if (!appliances.some((a) => a.site_id === id)) {
          results.push(result({
            key: `${keyBase}.door.${id}`, scenario: sc.id, check: `Кухня: створка ${id} (запрошена профилем)`, section: "geometry", status: "unknown",
            room, objects: [table.site_id], sources: ["model", `profile:${sc.id}`],
            explanation: `Профиль «${sc.label}» требует открытие створки ${id}, но среди техники кухни её нет — проверка не выполняется, отсутствие не «не применимо».`,
            needs: [`створка ${id}: проверить site_id, роль (survey.roles: fridge/dishwasher/oven) и принадлежность кухне (id_room или полигон комнаты)`],
          }));
        }
      }
      // №7: сторона известна — ключ результата содержит сторону и при нехватке
      // числовых входов, чтобы в сравнении сценариев не было «нет проверки»
      if (sides.length === 0) {
        const needs = [...globalNeeds, `стороны стола ${table.site_id} со стульями (kitchen.chair_sides: x+/x-/y+/y-)`];
        results.push(result({
          key: `${keyBase}.chair`, scenario: sc.id, check: "Кухня: проход за выдвинутым стулом", section: "geometry", status: "unknown",
          room, objects: [table.site_id], sources: ["model", `profile:${sc.id}`],
          explanation: `Стол ${table.name} ${table.site_id} ${table.width_mm}×${table.depth_mm} мм (модель). Для проверки прохода не хватает входных данных; геометрия не придумывается.`,
          needs,
        }));
        continue;
      }
      for (const side of sides) {
        const key = `${keyBase}.${side}`;
        if (globalNeeds.length > 0) {
          results.push(result({
            key: `${key}.chair`, scenario: sc.id, check: `Кухня: проход за выдвинутым стулом (сторона ${side})`, section: "geometry", status: "unknown",
            room, objects: [table.site_id], sources: ["model", `profile:${sc.id}`],
            explanation: `Стол ${table.name} ${table.site_id} ${table.width_mm}×${table.depth_mm} мм (модель). Для проверки прохода не хватает входных данных; геометрия не придумывается.`,
            needs: globalNeeds,
          }));
          continue;
        }
        const min = k.min_passage_mm!;
        const pull = k.chair_pullout_mm!;
        const crit: Criterion = { op: ">=", value: min, unit: "mm" };
        const ownChairs = chairs.filter((c) => isChairOf(table, c));
        const bands = chairBands(table, side, ownChairs, survey);
        const pc = worstClearance(table, side, pull, base, bands);
        if (!pc) {
          results.push(result({
            key: `${key}.chair`, scenario: sc.id, check: `Кухня: проход за выдвинутым стулом (сторона ${side})`, section: "geometry", status: "unknown",
            room, objects: [table.site_id], criterion: crit, sources: ["model", `profile:${sc.id}`],
            explanation: "В направлении прохода в модели нет ни стены, ни предмета: контур помещения не замкнут.",
            needs: [`контур кухни со стороны ${side} стола ${table.site_id}: стена или мебель по обмеру`],
          }));
          continue;
        }
        const conf = passageSurveyConfirm(table, side, survey, sc);
        const bandNote = ` Полоса прохода за стулом: ${pc.bandLabel}${pc.bandSource ? ` (${pc.bandSource})` : ""}.`;
        const modelNote = `Стол ${table.width_mm}×${table.depth_mm} мм (модель), стул выдвинут на ${pull} мм; свободно ${Math.round(pc.clearance)} мм до «${pc.limit.what}», требуется ≥ ${min} мм. Положения — по модели, не по обмеру.${bandNote}`;
        results.push(result({
          key: `${key}.chair`, scenario: sc.id, check: `Кухня: проход за выдвинутым стулом (сторона ${side})`, section: "geometry",
          status: !conf.ok ? "unknown" : pc.clearance >= min ? "pass" : "conflict",
          room, objects: [table.site_id, pc.limit.id], fact: mm(pc.clearance), criterion: crit,
          sources: ["model", `profile:${sc.id}`, ...(pc.bandSource ? [pc.bandSource] : []), ...(!conf.ok ? [`survey:${conf.surveyId}`] : [])],
          explanation: !conf.ok ? `${modelNote} ${conf.explanation}` : modelNote,
          needs: !conf.ok ? conf.needs : [],
        }));

        // открытые створки
        const requested = k.open_doors;
        const doorApps = requested ? appliances.filter((a) => requested.includes(a.site_id)) : appliances;
        if (doorApps.length === 0 && (requested === undefined || requested.length === 0)) {
          results.push(result({
            key: `${key}.doors`, scenario: sc.id, check: `Кухня: проход при открытых створках техники (сторона ${side})`, section: "geometry", status: "not_applicable",
            room, objects: [table.site_id], sources: ["model", `profile:${sc.id}`],
            explanation: "В кухне модели нет холодильника/ПММ/духовки (или профиль не открывает ни одну створку).",
          }));
          continue;
        }
        for (const app of doorApps) {
          const dk = `${key}.door.${app.site_id}`;
          const check = `Кухня: проход за стулом при открытой створке ${app.name} (сторона ${side})`;
          const ev = evalDoor(app, survey);
          if (ev.kind === "missing") {
            results.push(result({
              key: dk, scenario: sc.id, check, section: "geometry", status: "unknown",
              room, objects: [table.site_id, app.site_id], criterion: crit, sources: ["model", `profile:${sc.id}`],
              explanation: `Габарит створки ${app.site_id} неизвестен: без него проход «pass» не выдаётся. Корпус техники в модели — не зона открывания.`,
              needs: [ev.need],
            }));
            continue;
          }
          const combos = ev.polys.flatMap((v) =>
            bands.map((b) => ({
              hinge: v.hinge,
              bandLabel: b.label,
              bandSource: b.source,
              r: passageClearance(table, side, pull, [...base, { id: app.site_id, poly: v.poly, what: `открытая створка ${app.name} ${app.site_id}` }], b.band),
            })));
          if (combos.some((v) => v.r === null)) {
            results.push(result({
              key: dk, scenario: sc.id, check, section: "geometry", status: "unknown",
              room, objects: [table.site_id, app.site_id], criterion: crit, sources: ["model", `profile:${sc.id}`, `survey:${ev.entry.id}`],
              explanation: "Контур помещения в направлении прохода не замкнут.",
              needs: [`контур кухни со стороны ${side} стола ${table.site_id}`],
            }));
            continue;
          }
          const vals = combos.map((v) => ({ hinge: v.hinge, c: v.r!.clearance, limit: v.r!.limit }));
          const worst = vals.reduce((a, b) => (b.c < a.c ? b : a));
          const allPass = vals.every((v) => v.c >= min);
          const allFail = vals.every((v) => v.c < min);
          const status: AuditStatus = !conf.ok ? "unknown" : allPass ? "pass" : allFail ? "conflict" : "unknown";
          const hingeNote = ev.entry.swing === "hinged" && !ev.entry.hinge
            ? ` Сторона навески не задана — проверены оба варианта: ${vals.map((v) => `${v.hinge}: ${Math.round(v.c)} мм`).join(", ")}.`
            : "";
          results.push(result({
            key: dk, scenario: sc.id, check, section: "geometry", status,
            room, objects: [table.site_id, app.site_id, ...(worst.limit.id !== app.site_id ? [worst.limit.id] : [])],
            fact: mm(worst.c), criterion: crit, sources: ["model", `profile:${sc.id}`, `survey:${ev.entry.id}`, ...(!conf.ok ? [`survey:${conf.surveyId}`] : [])],
            explanation: `Стул выдвинут на ${pull} мм, створка ${app.site_id} (${ev.entry.swing === "drop" ? "откидная" : `распашная ${ev.entry.open_angle_deg}°`}, полотно ${ev.entry.leaf_mm} мм, ${ev.entry.source}); наименьший просвет ${Math.round(worst.c)} мм до «${worst.limit.what}», требуется ≥ ${min} мм.${hingeNote}${bandNote}${!conf.ok ? ` ${conf.explanation}` : ""}`,
            needs: status === "unknown" && conf.ok ? [`сторона навески створки ${app.site_id} (hinge: min/max)`] : !conf.ok ? conf.needs : [],
          }));
        }
      }
    }
    // сверка модельных размеров стола с обмером (не зависит от сценария)
    results.push(...dimensionReconciliation(table, survey, room));
  }
  for (const app of appliances) results.push(...dimensionReconciliation(app, survey, roomLabel(app)));
  return { results, inventory };
}

/** Ручная сверка: модельные габариты предмета против записей обмера. */
function dimensionReconciliation(it: CompactItem, survey: SurveyRecord, room: string | null): AuditResult[] {
  const out: AuditResult[] = [];
  const model: Record<"width" | "depth", number> = { width: it.width_mm, depth: it.depth_mm };
  for (const q of ["width", "depth"] as const) {
    const key = `manual.dimension.${it.site_id}.${q}`;
    const check = `Сверка ${q === "width" ? "ширины" : "глубины"} ${it.name} с обмером`;
    const e = entriesOf(survey, "dimension", it.site_id).find((d: SurveyDimension) => d.quantity === q);
    if (!e) {
      out.push(result({
        key, scenario: null, check, section: "manual", status: "unknown", room, objects: [it.site_id],
        fact: mm(model[q]), sources: ["model"],
        explanation: `В модели ${model[q]} мм; обмера нет — модельный размер не считается подтверждённым.`,
        needs: [`замерить ${q === "width" ? "ширину" : "глубину"} ${it.name} ${it.site_id} (источник, дата, черновой/чистовой)`],
      }));
      continue;
    }
    if (survey.tolerance_mm === undefined) {
      out.push(result({
        key, scenario: null, check, section: "manual", status: "unknown", room, objects: [it.site_id],
        fact: mm(e.value_mm), sources: ["model", `survey:${e.id}`],
        explanation: `Модель ${model[q]} мм, обмер ${e.value_mm} мм; допуск сверки не задан.`,
        needs: ["допуск сверки модель↔обмер (survey.tolerance_mm)"],
      }));
      continue;
    }
    const diff = Math.abs(model[q] - e.value_mm);
    out.push(result({
      key, scenario: null, check, section: "manual", status: diff <= survey.tolerance_mm ? "pass" : "conflict", room, objects: [it.site_id],
      fact: mm(diff), criterion: { op: "|Δ|<=", value: survey.tolerance_mm, unit: "mm" }, sources: ["model", `survey:${e.id}`],
      explanation: `Модель ${model[q]} мм, обмер ${e.value_mm} мм (${e.state === "finish" ? "чистовой" : "черновой"}, ${e.source}, ${e.date}); расхождение ${Math.round(diff)} мм.`,
    }));
  }
  return out;
}

// ---------------------------------------------------------------- санузел

function bathroomChecks(cm: CompactModel, survey: SurveyRecord, rooms: string[], roomOf: Map<string, ItemRoomBinding>): { results: AuditResult[]; inventory: InventoryEntry[] } {
  const results: AuditResult[] = [];
  const inventory: InventoryEntry[] = [];
  if (rooms.length === 0) {
    results.push(result({
      key: "bathroom.room", scenario: null, check: "Санузел: помещение", section: "manual", status: "unknown", sources: ["model"],
      explanation: "Санузел в модели не определён (по имени комнаты и survey.rooms.bathroom).",
      needs: ["указать санузел: survey.rooms.bathroom (id rooms2) или имя комнаты"],
    }));
    return { results, inventory };
  }
  const pipesOf = (id: string): CompactPipe[] => cm.pipes.filter((p) => p.connected.includes(id));
  for (const room of rooms) {
    const items = cm.items.filter((it) => inRoom(roomOf.get(it.site_id), room));
    const withRole = items.map((it) => ({ it, role: roleOf(it, survey) })).filter((x): x is { it: CompactItem; role: ItemRole } => x.role !== null);
    for (const { it, role } of withRole) {
      if (!["toilet", "sink", "bath", "shower", "washer", "riser", "waterspot", "dishwasher"].includes(role)) continue;
      inventory.push({
        room, role, site_id: it.site_id, name: it.name, width_mm: it.width_mm, depth_mm: it.depth_mm,
        x_mm: it.x_mm, y_mm: it.y_mm, angle_deg: it.angle_deg,
        pipes: pipesOf(it.site_id).map((p) => ({ site_id: p.site_id, type: p.type, length_mm: p.length_mm })),
      });
    }
    const fixtures = withRole.filter((x) => DRAIN_FIXTURES.includes(x.role));
    const risers = withRole.filter((x) => x.role === "riser");

    if (fixtures.length === 0) {
      results.push(result({
        key: `bathroom.${room}.gravity`, scenario: null, check: "Санузел: самотёк от приборов", section: "engineer", status: "not_applicable", room,
        sources: ["model"], explanation: "В помещении модели нет приборов с отводом в канализацию.",
      }));
    }
    for (const { it, role } of fixtures) {
      results.push(gravityCheck(it, role, room, risers.map((r) => r.it), pipesOf(it.site_id), survey));
    }

    // отметка чистового пола
    const ff = entriesOf(survey, "finish_floor_level", room) as SurveyFinishFloor[];
    const ffFinish = ff.find((e) => e.state === "finish");
    results.push(result({
      key: `bathroom.${room}.finish_floor`, scenario: null, check: "Санузел: отметка чистового пола", section: "manual",
      status: ffFinish ? "pass" : "unknown", room, objects: [room],
      fact: ffFinish ? mm(ffFinish.value_mm) : null, sources: ffFinish ? [`survey:${ffFinish.id}`] : [],
      explanation: ffFinish
        ? `Отметка ЧП ${ffFinish.value_mm} мм от «${ffFinish.datum}» (${ffFinish.source}, ${ffFinish.date}). Это подтверждение исходных данных, не проверка пирога пола.`
        : ff.length > 0 ? "Есть только черновая отметка: чистовой уровень пола не подтверждён." : "Отметка чистового пола не задана.",
      needs: ffFinish ? [] : [`отметка чистового пола помещения ${room} (мм, от какой базы) — проект пола или решение проектировщика`],
    }));

    // доступ к ревизии
    if (risers.length === 0) {
      const none = (entriesOf(survey, "revision_access", room) as SurveyRevisionAccess[]).find((e) => e.access === "none_present");
      results.push(result({
        key: `bathroom.${room}.revision`, scenario: null, check: "Санузел: доступ к ревизии и отсечкам стояков", section: "manual",
        status: none ? "not_applicable" : "unknown", room, objects: [room], sources: none ? [`survey:${none.id}`] : ["model"],
        explanation: none
          ? `Отсутствие стояков в помещении подтверждено (${none.source}, ${none.date}).`
          : "Стояков в модели помещения нет; отсутствие объекта на плане не доказывает его отсутствие в квартире.",
        needs: none ? [] : [`подтвердить обмером наличие/отсутствие стояков, ревизий и отсечек в помещении ${room}`],
      }));
    }
    for (const { it } of risers) {
      const e = (entriesOf(survey, "revision_access", it.site_id) as SurveyRevisionAccess[])[0];
      const status: AuditStatus = !e ? "unknown" : e.access === "closed" ? "conflict" : e.access === "none_present" ? "unknown" : "pass";
      results.push(result({
        key: `bathroom.${room}.revision.${it.site_id}`, scenario: null, check: `Санузел: доступ к ревизии стояка ${it.name}`, section: "manual",
        status, room, objects: [it.site_id], sources: e ? [`survey:${e.id}`] : ["model"],
        explanation: !e
          ? `Стояк ${it.site_id} на плане есть; способ доступа к ревизии/отсечкам не подтверждён.`
          : e.access === "closed"
            ? `Стояк ${it.site_id} зашит без люка (${e.source}, ${e.date}): доступ к ревизии не сохранён.`
            : `Доступ: ${e.access === "hatch" ? "люк" : "открыт"} (${e.source}, ${e.date}). Размер люка и удобство обслуживания — по месту.`,
        needs: !e || e.access === "none_present" ? [`способ доступа к ревизии/отсечкам стояка ${it.site_id}: открыт / люк (размер) / зашит`] : [],
      }));
    }
  }
  return { results, inventory };
}

function gravityCheck(it: CompactItem, role: ItemRole, room: string, risers: CompactItem[], pipes: CompactPipe[], survey: SurveyRecord): AuditResult {
  const drainPipes = pipes.filter((p) => p.type === "drainage_pipe");
  const outlet = (entriesOf(survey, "elevation", it.site_id) as SurveyElevation[]).find((e) => e.role === "outlet");
  // Врезка (этап 458, ревью №4): явная связь в обмере (route_length.riser) или
  // однозначная связь на плане (труба прибора ведёт к одному стояку).
  // Первая попавшаяся запись не берётся: несколько кандидатов — «unknown»,
  // порядок записей обмера вывод не определяет.
  const inletOf = (rid: string): SurveyElevation | undefined =>
    (entriesOf(survey, "elevation", rid) as SurveyElevation[]).find((e) => e.role === "inlet");
  const linked = risers.filter((r) => drainPipes.some((p) => p.connected.includes(r.site_id)));
  const riserPool = linked.length > 0 ? linked : risers;
  const candidates = riserPool
    .map((r) => ({ riser: r, e: inletOf(r.site_id) }))
    .filter((x): x is { riser: CompactItem; e: SurveyElevation } => x.e !== undefined);
  const route = (entriesOf(survey, "route_length", it.site_id) as SurveyRouteLength[])[0];
  const eng = (entriesOf(survey, "engineer_param", it.site_id) as SurveyEngineerParam[])[0];
  let inlet: SurveyElevation | undefined;
  let inletRiser: string | undefined;
  const ambiguity: string[] = [];
  if (route?.riser !== undefined) {
    const cand = candidates.find((c) => c.riser.site_id === route.riser);
    if (cand) {
      inlet = cand.e;
      inletRiser = cand.riser.site_id;
    } else if (risers.some((r) => r.site_id === route.riser)) {
      // стояк назван явно, отметки врезки на нём нет — конкретный запрос ниже
      inletRiser = route.riser;
    } else {
      ambiguity.push(`в обмере указана врезка «${route.riser}» (route_length.riser), но стояк с таким site_id в модели помещения ${room} не найден`);
    }
  } else if (candidates.length === 1) {
    const only = candidates[0]!;
    inlet = only.e;
    inletRiser = only.riser.site_id;
  } else if (candidates.length > 1) {
    ambiguity.push(`врезка неоднозначна: отметки inlet есть у нескольких стояков (${candidates.map((c) => c.riser.site_id).join(", ")}) — указать конечную врезку (route_length.riser) и её отметку`);
  }
  const riserNames = riserPool.length > 0 ? ` ${riserPool.map((r) => r.site_id).join("/")}` : " (стояк в модели помещения не найден)";
  const needs: string[] = [...ambiguity];
  if (!outlet) needs.push(`отметка выпуска ${it.name} ${it.site_id} (мм, от какой базы) — паспорт прибора/замер`);
  if (!inlet) needs.push(`отметка врезки в стояк${inletRiser ? ` ${inletRiser}` : riserNames} — замер`);
  if (!route) needs.push(`длина трассы отвода от ${it.site_id} до врезки (мм, по трассе с фасонными частями, не расстояние между центрами)`);
  if (!eng) needs.push(`уклон отвода и реквизиты решения инженера ВК для ${it.site_id} (аудит уклон не назначает)`);
  if (outlet && inlet && outlet.datum !== inlet.datum) needs.push(`отметки выпуска (${outlet.datum}) и врезки (${inlet.datum}) — от разных баз; привести к одной`);
  const planNote = drainPipes.length > 0
    ? `На плане есть труба канализации ${drainPipes.map((p) => `${p.site_id} (${p.length_mm} мм по плану)`).join(", ")} — наличие трубы не подтверждает самотёк.`
    : "Трасса канализации от прибора на плане не нарисована.";
  const base = {
    key: `bathroom.${room}.gravity.${it.site_id}`, scenario: null, check: `Санузел: осуществимость самотёка от ${it.name}`,
    section: "engineer" as AuditSection, room, objects: [it.site_id, ...drainPipes.map((p) => p.site_id), ...riserPool.map((r) => r.site_id)],
  };
  if (needs.length > 0) {
    return result({
      ...base, status: "unknown", sources: ["model", ...[outlet, inlet, route, eng].filter(Boolean).map((e) => `survey:${e!.id}`)],
      explanation: `${role}: для оценки самотёка не хватает отметок/параметров. ${planNote} Допуск к монтажу аудит не выдаёт.`,
      needs,
    });
  }
  const available = outlet!.value_mm - inlet!.value_mm;
  const required = eng!.slope * route!.value_mm;
  const sources = ["model", `survey:${outlet!.id}`, `survey:${inlet!.id}`, `survey:${route!.id}`, `survey:${eng!.id}`];
  if (available < required) {
    return result({
      ...base, status: "conflict", fact: mm(available), criterion: { op: ">=", value: Math.round(required), unit: "mm" }, sources,
      explanation: `Перепад отметок ${Math.round(available)} мм меньше требуемого уклоном инженера ${eng!.slope} × ${route!.value_mm} мм = ${Math.round(required)} мм (${eng!.document}). Даже без учёта фасонных частей самотёк по этой трассе невозможен.`,
      needs: [`решение инженера ВК: перенос прибора/трассы, другая врезка или подиум для ${it.site_id}`],
    });
  }
  return result({
    ...base, status: "unknown", fact: mm(available), criterion: { op: ">=", value: Math.round(required), unit: "mm" }, sources,
    explanation: `Перепад отметок ${Math.round(available)} мм ≥ ${eng!.slope} × ${route!.value_mm} мм = ${Math.round(required)} мм — необходимое условие выполнено, но вертикальные смещения фасонных частей, наружный габарит трубы и пирог пола аудит не считает. Это не допуск к монтажу.`,
    needs: [`профиль отвода ${it.site_id} с фасонными частями и толщиной пирога пола — инженер ВК`],
  });
}

// ---------------------------------------------------------------- сборка

/**
 * Привязка предметов к комнатам (этап 458, ревью №5; аналог items_list в
 * src/model/items.ts): по явному id_room ИЛИ по полигону комнаты (точка pc).
 * Предмет без id_room, стоящий внутри полигона кухни, учитывается; предмет с
 * ошибочным id_room находится по полигону. Молча менять область проверки
 * нельзя: полигона нет или полигон не определён — предмет не привязан.
 */
type ItemRoomBinding = { declared: string | null; polygons: string[] };

function roomBindings(model: Model): Map<string, ItemRoomBinding> {
  const rooms = roomPolygons(model);
  const out = new Map<string, ItemRoomBinding>();
  for (const it of Object.values(model.items ?? {})) {
    const declared = typeof it.id_room === "string" && it.id_room !== "" ? it.id_room : null;
    const polygons: string[] = [];
    for (const r of rooms) {
      if (r.roomId === null) continue;
      if (pointInPolygon(r.polygon, it.pc)) polygons.push(r.roomId);
    }
    out.set(it.id, { declared, polygons });
  }
  return out;
}

function inRoom(binding: ItemRoomBinding | undefined, room: string): boolean {
  if (!binding) return false;
  return binding.declared === room || binding.polygons.includes(room);
}

/**
 * Аудит планировки только для чтения. Вход проверяется общим валидатором
 * (этап 458, ревью №3): структура, конечность, диапазоны, обязательные
 * реквизиты записей; ошибочные значения — INVALID_ARGUMENT с путём поля,
 * допустимые пропуски — «unknown» с конкретным запросом, никогда «pass».
 * Модель и запись не мутируют.
 */
export function auditLayout(input: AuditInput): AuditReport {
  const model = auditModelInput(input.model) as Model;
  const survey = validateSurvey(input.survey);
  const scenarios = validateScenarios(input.scenarios);
  const cm = compactModel(model);
  const rooms = detectRooms(model, survey);
  const roomOf = roomBindings(model);
  const kitchen = kitchenChecks(cm, survey, scenarios, rooms.kitchen, roomOf);
  const bath = bathroomChecks(cm, survey, rooms.bathroom, roomOf);
  const results = [...kitchen.results, ...bath.results];
  return {
    read_only: true,
    units: { model: "cm", report: "mm" },
    survey: survey.id,
    scenarios: scenarios.map((s) => ({ id: s.id, label: s.label })),
    rooms,
    inventory: [...kitchen.inventory, ...bath.inventory],
    results,
    comparison: compareScenarios(results, scenarios),
  };
}

/** Сравнение сценариев по ключу проверки. Проверки без сценария одинаковы для всех. */
export function compareScenarios(results: AuditResult[], scenarios: Array<{ id: string }>): ComparisonRow[] {
  const rows = new Map<string, ComparisonRow>();
  for (const r of results) {
    let row = rows.get(r.key);
    if (!row) {
      row = { key: r.key, check: r.check, objects: r.objects, statuses: {}, differs: false };
      rows.set(r.key, row);
    }
    if (r.scenario === null) for (const s of scenarios) row.statuses[s.id] = r.status;
    else row.statuses[r.scenario] = r.status;
  }
  for (const row of rows.values()) {
    row.differs = new Set(scenarios.map((s) => row.statuses[s.id] ?? "absent")).size > 1;
  }
  return [...rows.values()];
}
