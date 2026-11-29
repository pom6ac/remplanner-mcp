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
import { clearanceAhead, doorZone, framePoly, polysIntersect, sideAxes, toLocal, wallPoly, type Frame, type Poly } from "./geometry.ts";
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

/**
 * Исход каждой полосы прохода (этап 465, ревью D): полоса либо даёт известный
 * просвет до препятствия, либо в её направлении препятствий нет (контур
 * помещения не замкнут) — «открытая». Исходы не смешиваются: доказанный
 * конфликт в одной полосе не стирается открытой другой.
 */
type BandOutcome =
  | { kind: "known"; clearance: number; limit: Obstacle; bandLabel: string; bandSource?: string }
  | { kind: "open"; bandLabel: string; bandSource?: string };

function bandClearances(table: CompactItem, side: Side, pull: number, obstacles: Obstacle[], bands: Band[]): BandOutcome[] {
  const ax = sideAxes(frameOf(table), side);
  const edge = ax.face + pull;
  const out: BandOutcome[] = [];
  for (const b of bands) {
    let best: { clearance: number; limit: Obstacle } | null = null;
    for (const o of obstacles) {
      const c = clearanceAhead(ax, edge, o.poly, b.band);
      if (c === null) continue;
      if (!best || c < best.clearance) best = { clearance: c, limit: o };
    }
    out.push(best ? { kind: "known", clearance: best.clearance, limit: best.limit, bandLabel: b.label, bandSource: b.source } : { kind: "open", bandLabel: b.label, bandSource: b.source });
  }
  return out;
}

function worstKnown(outcomes: BandOutcome[]): { clearance: number; limit: Obstacle; bandLabel: string; bandSource?: string } | null {
  let best: { clearance: number; limit: Obstacle; bandLabel: string; bandSource?: string } | null = null;
  for (const o of outcomes) {
    if (o.kind !== "known") continue;
    if (!best || o.clearance < best.clearance) best = { clearance: o.clearance, limit: o.limit, bandLabel: o.bandLabel, bandSource: o.bandSource };
  }
  return best;
}

/**
 * Полосы прохода за стулом (этапы 458, 461, 465). Положение стула из обмера
 * (chair_position) — авторитетно; каждая запись сопоставляется конкретному
 * стулу (этап 465, ревью B): запись с chair — этому стулу, запись без chair —
 * единственному стулью стороны; остальных стульев стороны у записи нет —
 * несколько стульев и запись без привязки — «unknown» с запросом сопоставления.
 * Стульям стороны без записи даются модельные полосы (этап 465, ревью B).
 * Пересекающиеся полосы обмера одной стороны — взаимоисключающие обмеры:
 * расчёт не выполняется, «unknown» с запросом.
 * Сторона стула определяется по положению относительно грани стола, а не по
 * знаку координаты от центра (этап 465, ревью A): стул относится к стороне,
 * когда его центр выходит за плоскость грани. Нет ни записей, ни стульев у
 * стороны — вся грань стола (задокументированная полоса); пустой список
 * полос недопустим (этап 465, ревью A).
 */
type Band = { band?: { from: number; to: number }; label: string; source?: string };

type BandSource = { need: string; sources: string[] };

function modelChairBand(ax: ReturnType<typeof sideAxes>, c: CompactItem): Band {
  const poly = framePoly(frameOf(c));
  let lo = Infinity;
  let hi = -Infinity;
  for (const p of poly) {
    const l = ax.project(p).lat;
    lo = Math.min(lo, l);
    hi = Math.max(hi, l);
  }
  return { band: { from: lo, to: hi }, label: `стул ${c.site_id} (модель)`, source: undefined };
}

function chairBands(table: CompactItem, side: Side, ownChairs: CompactItem[], survey: SurveyRecord): { bands: Band[]; conflict: BandSource | null } {
  const ax = sideAxes(frameOf(table), side);
  const sideChairs = ownChairs.filter((c) => ax.project({ x: c.x_mm, y: c.y_mm }).out > ax.face);
  const cps = (entriesOf(survey, "chair_position", table.site_id) as SurveyChairPosition[]).filter((e) => e.side === side);
  const unnamed = cps.filter((cp) => !cp.chair);
  if (unnamed.length > 0 && sideChairs.length > 1) {
    return {
      bands: [],
      conflict: {
        need: `записи chair_position ${unnamed.map((cp) => cp.id).join(", ")} стороны ${side} стола ${table.site_id} не привязаны к стулу (chair), а у стороны несколько стульев модели (${sideChairs.map((c) => c.site_id).join(", ")}) — сопоставить каждую запись со стулом: указать chair (site_id стула) в записи`,
        sources: unnamed.map((cp) => `survey:${cp.id}`),
      },
    };
  }
  const measured = new Set<string>();
  const bands: Band[] = cps.map((cp) => {
    if (cp.chair) measured.add(cp.chair);
    return {
      band: { from: cp.offset_mm - cp.seat_width_mm / 2, to: cp.offset_mm + cp.seat_width_mm / 2 },
      label: `положение стула${cp.chair ? ` ${cp.chair}` : ""} из обмера`,
      source: `survey:${cp.id}`,
    };
  });
  for (const c of sideChairs) {
    if (!measured.has(c.site_id)) bands.push(modelChairBand(ax, c));
  }
  if (bands.length === 0) return { bands: [{ label: "вся грань стола (стулья у этой стороны не найдены)" }], conflict: null };
  for (let i = 0; i < bands.length; i++) {
    if (!bands[i]!.source) continue;
    for (let j = i + 1; j < bands.length; j++) {
      if (!bands[j]!.source) continue;
      const a = bands[i]!.band!;
      const b = bands[j]!.band!;
      if (a.from < b.to - 1e-6 && b.from < a.to - 1e-6) {
        return {
          bands,
          conflict: {
            need: `записи chair_position ${cps[i]!.id} и ${cps[j]!.id} задают пересекающиеся полосы положения стула на стороне ${side} стола ${table.site_id} (${Math.round(a.from)}…${Math.round(a.to)} и ${Math.round(b.from)}…${Math.round(b.to)} мм) — взаимоисключающие обмеры: уточнить, обе ли записи верны, или оставить одну`,
            sources: [`survey:${cps[i]!.id}`, `survey:${cps[j]!.id}`],
          },
        };
      }
    }
  }
  return { bands, conflict: null };
}

/**
 * Подтверждён ли чистовым обмером контур стола со стороны прохода (этапы 458,
 * 461; ревью №1 и №8). Релевантный размер: для сторон y± — глубина, для x± —
 * ширина. Учитываются ВСЕ чистовые обмеры этого размера (этап 461, ревью №1):
 * записи, противоречащие друг другу, — «unknown» с запросом согласования;
 * согласующиеся между собой, но противоречащие модели — тоже «unknown» с
 * сохранённой модельной оценкой. Допуск не задан в профиле — «unknown»
 * (два профиля могут задать разные допуски одному замеру).
 */
function passageSurveyConfirm(table: CompactItem, side: Side, survey: SurveyRecord, sc: ScenarioProfile): { ok: true } | { ok: false; surveyIds: string[]; explanation: string; needs: string[] } {
  const q: "width" | "depth" = side.startsWith("y") ? "depth" : "width";
  const dims = (entriesOf(survey, "dimension", table.site_id) as SurveyDimension[]).filter((d) => d.quantity === q && d.state === "finish");
  if (dims.length === 0) return { ok: true };
  const model = q === "width" ? table.width_mm : table.depth_mm;
  const what = q === "width" ? "ширина" : "глубина";
  const tol = sc.kitchen?.dimension_tolerance_mm;
  const ids = dims.map((d) => d.id);
  const values = dims.map((d) => d.value_mm);
  const listed = `${values.join(" / ")} мм (записи ${ids.join(", ")})`;
  if (tol === undefined) {
    return {
      ok: false, surveyIds: ids,
      explanation: `Чистовой обмер ${what} стола ${listed} не сверен с модельными ${model} мм — сценарный допуск сравнения не задан.`,
      needs: [`сценарный допуск сравнения «модель ↔ чистовой обмер» (kitchen.dimension_tolerance_mm) в профиле «${sc.label}»`],
    };
  }
  const spread = Math.max(...values) - Math.min(...values);
  if (spread > tol) {
    return {
      ok: false, surveyIds: ids,
      explanation: `Чистовые обмеры ${what} стола противоречат друг другу: ${listed}, разнос ${Math.round(spread)} мм больше допуска ${tol} мм — контур стола не подтверждён, оценка прохода по модели не выдаётся.`,
      needs: [`согласовать записи чистового обмера ${what} стола ${table.site_id} (${ids.join(", ")}): значения расходятся больше допуска — оставить подтверждённую или перемерить`],
    };
  }
  const diverged = dims.filter((d) => Math.abs(model - d.value_mm) > tol);
  if (diverged.length === 0) return { ok: true };
  return {
    ok: false, surveyIds: diverged.map((d) => d.id),
    explanation: `Чистовой обмер ${what} стола ${listed} противоречит модели ${model} мм (допуск ${tol} мм): грань стола может быть смещена, оценка прохода по модели не подтверждена.`,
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

  // №2 (этапы 458, 461): из препятствий исключаются только текущий стол и
  // его стулья. Свой стул — тот, что явно назван в chair_position.chair,
  // либо однозначный по геометрии: контур стула пересекает контур ровно
  // одного стола. Стул у двух столов без явной привязки не исключается
  // из препятствий ни у одного из них (худший случай) и даёт «unknown»
  // с запросом привязки — молчаливый выбор стола запрещён.
  const explicitChairOf = new Map<string, string>();
  const conflictingExplicit = new Set<string>();
  for (const cp of entriesOf(survey, "chair_position") as SurveyChairPosition[]) {
    if (!cp.chair) continue;
    const prev = explicitChairOf.get(cp.chair);
    if (prev !== undefined && prev !== cp.element) conflictingExplicit.add(cp.chair);
    else explicitChairOf.set(cp.chair, cp.element);
  }
  const tablePolys = new Map(tables.map((t) => [t.site_id, framePoly(frameOf(t))]));
  const chairWindows = new Map<string, string[]>();
  for (const c of chairs) {
    const cp = framePoly(frameOf(c));
    chairWindows.set(c.site_id, tables.filter((t) => polysIntersect(tablePolys.get(t.site_id)!, cp)).map((t) => t.site_id));
  }
  const ambiguousChairs = new Set(
    chairs
      .filter((c) => conflictingExplicit.has(c.site_id) || (!explicitChairOf.has(c.site_id) && chairWindows.get(c.site_id)!.length > 1))
      .map((c) => c.site_id),
  );
  const ownChairsOf = (table: CompactItem): CompactItem[] =>
    chairs.filter((c) => {
      if (ambiguousChairs.has(c.site_id)) return false;
      const ex = explicitChairOf.get(c.site_id);
      if (ex !== undefined) return ex === table.site_id;
      const win = chairWindows.get(c.site_id)!;
      return win.length === 1 && win[0] === table.site_id;
    });

  for (const table of tables) {
    const room = roomLabel(table);
    // №2: препятствия — отдельно для каждого стола; неоднозначные стулья остаются препятствиями
    const ownChairs = ownChairsOf(table);
    const own = new Set<string>([table.site_id, ...ownChairs.map((c) => c.site_id)]);
    const base = staticObstacles(cm, own, survey);
    for (const cid of ambiguousChairs) {
      const win = chairWindows.get(cid)!;
      results.push(result({
        key: `kitchen.passage.${table.site_id}.chair_binding.${cid}`, scenario: null,
        check: "Кухня: принадлежность стула столу", section: "manual", status: "unknown", room,
        objects: [table.site_id, cid], sources: ["model"],
        explanation: win.length > 1
          ? `Стул ${cid} контуром пересекает несколько столов (${win.join(", ")}); из препятствий он не исключён (худший случай), но расчёт прохода без привязки не подтверждён.`
          : `Стул ${cid} назван в записях chair_position за разными столами — явная привязка противоречива; из препятствий он не исключён (худший случай).`,
        needs: [`указать принадлежность стула ${cid}: запись chair_position с chair: «${cid}» и element — site_id одного стола`],
      }));
    }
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
        const requested = k.open_doors;
        const doorApps = requested ? appliances.filter((a) => requested.includes(a.site_id)) : appliances;
        const { bands, conflict: bandConflict } = chairBands(table, side, ownChairs, survey);
        if (bandConflict) {
          // №1 (этап 461): взаимоисключающие обмеры положения стула — расчёт
          // не выполняется, «unknown» с запросом уточнения; выбор первой
          // записи запрещён
          results.push(result({
            key: `${key}.chair`, scenario: sc.id, check: `Кухня: проход за выдвинутым стулом (сторона ${side})`, section: "geometry", status: "unknown",
            room, objects: [table.site_id], criterion: crit, sources: ["model", `profile:${sc.id}`, ...bandConflict.sources],
            explanation: bandConflict.need,
            needs: [bandConflict.need],
          }));
        } else {
          // исход каждой полосы сохраняется (этап 465, ревью D): доказанный
          // конфликт в одной полосе не стирается открытой другой; pass — только
          // когда все полосы подтверждены выше минимума
          const outcomes = bandClearances(table, side, pull, base, bands);
          const openOutcomes = outcomes.filter((o) => o.kind === "open");
          const worst = worstKnown(outcomes);
          const bandSources = bands.flatMap((b) => (b.source ? [b.source] : [])).sort();
          const geoConflict = worst !== null && worst.clearance < min;
          const conf = geoConflict || openOutcomes.length === 0 ? passageSurveyConfirm(table, side, survey, sc) : null;
          const bandNote = worst ? ` Полоса прохода за стулом: ${worst.bandLabel}${worst.bandSource ? ` (${worst.bandSource})` : ""}.` : "";
          const modelNote = worst
            ? `Стол ${table.width_mm}×${table.depth_mm} мм (модель), стул выдвинут на ${pull} мм; свободно ${Math.round(worst.clearance)} мм до «${worst.limit.what}», требуется ≥ ${min} мм. Положения — по модели, не по обмеру.${bandNote}`
            : "";
          if (!geoConflict && openOutcomes.length > 0) {
            // в направлении прохода есть полосы без единого препятствия:
            // контур помещения не замкнут — неизвестно, а не «прошло»
            results.push(result({
              key: `${key}.chair`, scenario: sc.id, check: `Кухня: проход за выдвинутым стулом (сторона ${side})`, section: "geometry", status: "unknown",
              room, objects: [table.site_id], criterion: crit, sources: ["model", `profile:${sc.id}`, ...bandSources],
              explanation: `В направлении прохода нет ни стены, ни предмета (полосы: ${openOutcomes.map((o) => o.bandLabel).join("; ")}): контур помещения не замкнут.`,
              needs: [`контур кухни со стороны ${side} стола ${table.site_id}: стена или мебель по обмеру`],
            }));
          } else {
            results.push(result({
              key: `${key}.chair`, scenario: sc.id, check: `Кухня: проход за выдвинутым стулом (сторона ${side})`, section: "geometry",
              status: conf && !conf.ok ? "unknown" : geoConflict ? "conflict" : "pass",
              room, objects: [table.site_id, worst!.limit.id], fact: mm(worst!.clearance), criterion: crit,
              sources: ["model", `profile:${sc.id}`, ...bandSources, ...(conf && !conf.ok ? conf.surveyIds.map((id) => `survey:${id}`) : [])],
              explanation: !conf || conf.ok ? modelNote : `${modelNote} ${conf.explanation}`,
              needs: conf && !conf.ok ? conf.needs : [],
            }));
          }
        }

        // открытые створки
        if (doorApps.length === 0 && (requested === undefined || requested.length === 0)) {
          results.push(result({
            key: `${key}.doors`, scenario: sc.id, check: `Кухня: проход при открытых створках техники (сторона ${side})`, section: "geometry", status: "not_applicable",
            room, objects: [table.site_id], sources: ["model", `profile:${sc.id}`],
            explanation: "В кухне модели нет холодильника/ПММ/духовки, или профиль явно открывает ни одну створку (open_doors: []).",
          }));
          continue;
        }
        for (const app of doorApps) {
          const dk = `${key}.door.${app.site_id}`;
          const check = `Кухня: проход за стулом при открытой створке ${app.name} (сторона ${side})`;
          const ev = evalDoor(app, survey);
          if (bandConflict) {
            results.push(result({
              key: dk, scenario: sc.id, check, section: "geometry", status: "unknown",
              room, objects: [table.site_id, app.site_id], criterion: crit, sources: ["model", `profile:${sc.id}`, ...bandConflict.sources],
              explanation: bandConflict.need,
              needs: [bandConflict.need],
            }));
            continue;
          }
          if (ev.kind === "missing") {
            results.push(result({
              key: dk, scenario: sc.id, check, section: "geometry", status: "unknown",
              room, objects: [table.site_id, app.site_id], criterion: crit, sources: ["model", `profile:${sc.id}`],
              explanation: `Габарит створки ${app.site_id} неизвестен: без него проход «pass» не выдаётся. Корпус техники в модели — не зона открывания.`,
              needs: [ev.need],
            }));
            continue;
          }
          // №1 (этап 461): сначала исход каждой полосы при каждом варианте
          // навески, затем сравнение вариантов навески — иначе при известной
          // навеске смешение полос давало «unknown» с запросом уже известной
          // навески. Исход каждой полосы сохраняется (этап 465, ревью D):
          // доказанный конфликт не стирается открытой полосой.
          const variants: Array<{ hinge: string; outcomes: BandOutcome[] }> = [];
          for (const v of ev.polys) {
            const obs: Obstacle[] = [...base, { id: app.site_id, poly: v.poly, what: `открытая створка ${app.name} ${app.site_id}` }];
            variants.push({ hinge: v.hinge, outcomes: bandClearances(table, side, pull, obs, bands) });
          }
          const fails = (v: { outcomes: BandOutcome[] }): boolean => v.outcomes.some((o) => o.kind === "known" && o.clearance < min);
          const opens = (v: { outcomes: BandOutcome[] }): boolean => v.outcomes.some((o) => o.kind === "open");
          const conf = passageSurveyConfirm(table, side, survey, sc);
          const allFail = variants.length > 0 && variants.every(fails);
          const allPass = variants.every((v) => !fails(v) && !opens(v));
          const hingeUnset = ev.entry.swing === "hinged" && !ev.entry.hinge;
          const worstKnownAll = worstKnown(variants.flatMap((v) => v.outcomes));
          const openLabels = [...new Set(variants.filter((v) => !fails(v) && opens(v)).flatMap((v) => v.outcomes.filter((o) => o.kind === "open").map((o) => `${v.hinge}: ${o.bandLabel}`)))];
          let status: AuditStatus;
          const extraNeeds: string[] = [];
          if (!conf.ok) status = "unknown";
          else if (allFail) status = "conflict";
          else if (allPass) status = "pass";
          else {
            // смешанный исход: известный конфликт только при части вариантов
            // навески или открытый контур — вывода нет, только запросы
            status = "unknown";
            if (variants.some(fails) && hingeUnset) extraNeeds.push(`сторона навески створки ${app.site_id} (hinge: min/max)`);
            if (openLabels.length > 0) extraNeeds.push(`контур кухни со стороны ${side} стола ${table.site_id}`);
          }
          const hingeNote = hingeUnset
            ? ` Сторона навески не задана — проверены оба варианта: ${variants.map((v) => {
                const w = worstKnown(v.outcomes);
                const open = v.outcomes.filter((o) => o.kind === "open").length;
                return `${v.hinge}: ${w ? `${Math.round(w.clearance)} мм` : ""}${w && open ? ", " : ""}${open > 0 ? `полос без препятствий: ${open}` : ""}`;
              }).join(", ")}.`
            : "";
          const bandNote = worstKnownAll ? ` Полоса прохода за стулом: ${worstKnownAll.bandLabel}${worstKnownAll.bandSource ? ` (${worstKnownAll.bandSource})` : ""}.` : "";
          results.push(result({
            key: dk, scenario: sc.id, check, section: "geometry", status,
            room, objects: [table.site_id, app.site_id, ...(worstKnownAll && worstKnownAll.limit.id !== app.site_id ? [worstKnownAll.limit.id] : [])],
            fact: worstKnownAll ? mm(worstKnownAll.clearance) : null, criterion: crit,
            sources: ["model", `profile:${sc.id}`, `survey:${ev.entry.id}`, ...bands.flatMap((b) => (b.source ? [b.source] : [])).sort(), ...(!conf.ok ? conf.surveyIds.map((id) => `survey:${id}`) : [])],
            explanation: `${worstKnownAll ? `Стул выдвинут на ${pull} мм, створка ${app.site_id} (${ev.entry.swing === "drop" ? "откидная" : `распашная ${ev.entry.open_angle_deg}°`}, полотно ${ev.entry.leaf_mm} мм, ${ev.entry.source}); наименьший просвет ${Math.round(worstKnownAll.clearance)} мм до «${worstKnownAll.limit.what}», требуется ≥ ${min} мм.` : `Стул выдвинут на ${pull} мм, створка ${app.site_id} (${ev.entry.swing === "drop" ? "откидная" : `распашная ${ev.entry.open_angle_deg}°`}, полотно ${ev.entry.leaf_mm} мм, ${ev.entry.source}).`}${bandNote}${openLabels.length > 0 ? ` Полосы без препятствий в направлении прохода: ${openLabels.join("; ")} — контур помещения не замкнут.` : ""}${hingeNote}${!conf.ok ? ` ${conf.explanation}` : ""}`,
            needs: !conf.ok ? conf.needs : extraNeeds,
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
  // стояки-кандидаты врезки — по всей модели, не только в помещении (этап 465,
  // ревью C): связь по трубе важнее принадлежности комнате
  const allRisers = cm.items.filter((it) => roleOf(it, survey) === "riser");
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
      results.push(gravityCheck(it, role, room, risers.map((r) => r.it), allRisers, pipesOf(it.site_id), survey));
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

function gravityCheck(it: CompactItem, role: ItemRole, room: string, localRisers: CompactItem[], allRisers: CompactItem[], pipes: CompactPipe[], survey: SurveyRecord): AuditResult {
  const drainPipes = pipes.filter((p) => p.type === "drainage_pipe");
  const outlet = (entriesOf(survey, "elevation", it.site_id) as SurveyElevation[]).find((e) => e.role === "outlet");
  // Врезка (этапы 458, 461, 465; ревью №4 и C): выбор по явной привязке
  // (route_length.riser) или однозначной связи на плане; стояки-кандидаты
  // ищутся по всей модели (этап 465, ревью C): связь по трубе важнее
  // принадлежности комнате, врезка за границей помещения — не «чужая».
  // Затем ищется отметка inlet выбранного стояка; несколько несогласованных
  // отметок одной врезки и противоречащие записи трассы — «unknown»
  // с запросом сверки до вычисления перепада (этап 465, ревью C), порядок
  // записей обмера вывод не определяет.
  const inletElevations = (rid: string): SurveyElevation[] =>
    (entriesOf(survey, "elevation", rid) as SurveyElevation[]).filter((e) => e.role === "inlet");
  const linked = allRisers.filter((r) => drainPipes.some((p) => p.connected.includes(r.site_id)));
  const riserPool = linked.length > 0 ? linked : localRisers;
  const routes = entriesOf(survey, "route_length", it.site_id) as SurveyRouteLength[];
  const ambiguity: string[] = [];
  let route: SurveyRouteLength | undefined;
  const named = routes.filter((r) => r.riser !== undefined);
  if (routes.length > 1 && (new Set(named.map((r) => r.riser)).size > 1 || new Set(routes.map((r) => r.value_mm)).size > 1)) {
    const details = [...routes].sort((a, b) => (a.id < b.id ? -1 : 1)).map((r) => `${r.id}: ${r.value_mm} мм${r.riser !== undefined ? `, врезка ${r.riser}` : ", врезка не указана"}`).join("; ");
    ambiguity.push(`записи route_length прибора ${it.site_id} противоречат друг другу (${details}) — оставить одну подтверждённую трассу и её врезку`);
  } else {
    route = named[0] ?? routes[0];
  }
  const eng = (entriesOf(survey, "engineer_param", it.site_id) as SurveyEngineerParam[])[0];
  let inlet: SurveyElevation | undefined;
  let inletRiser: string | undefined;
  if (ambiguity.length === 0) {
    if (route?.riser !== undefined) {
      if (allRisers.some((r) => r.site_id === route.riser)) {
        inletRiser = route.riser;
      } else {
        ambiguity.push(`в обмере указана врезка «${route.riser}» (route_length.riser), но стояк с таким site_id в модели не найден`);
      }
    } else if (linked.length === 1) {
      inletRiser = linked[0]!.site_id;
    } else if (linked.length > 1) {
      ambiguity.push(`врезка неоднозначна: трасса прибора ${it.site_id} на плане связана с несколькими стояками (${linked.map((r) => r.site_id).join(", ")}) — указать конечную врезку (route_length.riser) и её отметку`);
    } else if (localRisers.length === 1) {
      inletRiser = localRisers[0]!.site_id;
    } else if (localRisers.length > 1) {
      const marked = localRisers.filter((r) => inletElevations(r.site_id).length > 0);
      ambiguity.push(marked.length > 0
        ? `врезка неоднозначна: в помещении ${room} стояки ${localRisers.map((r) => r.site_id).join(", ")}, связь прибора ${it.site_id} со стояком на плане не нарисована, отметки inlet есть у ${marked.map((r) => r.site_id).join(", ")} — указать конечную врезку (route_length.riser) и её отметку`
        : `врезка не определена: в помещении ${room} стояки ${localRisers.map((r) => r.site_id).join(", ")}, связь прибора ${it.site_id} со стояком на плане не нарисована — указать конечную врезку (route_length.riser) и её отметку`);
    }
  }
  if (inletRiser !== undefined) {
    const ins = inletElevations(inletRiser);
    if (ins.length > 1 && (new Set(ins.map((e) => e.value_mm)).size > 1 || new Set(ins.map((e) => e.datum)).size > 1)) {
      const details = [...ins].sort((a, b) => (a.id < b.id ? -1 : 1)).map((e) => `${e.id}: ${e.value_mm} мм от «${e.datum}»`).join(", ");
      ambiguity.push(`отметки врезки стояка ${inletRiser} противоречат друг другу (${details}) — согласовать записи до вычисления перепада`);
    } else {
      inlet = ins[0];
    }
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
