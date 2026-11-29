// Валидация входа аудита (этап 458, ревью №3): общий вход модуля, а не только CLI.
//
// JSON обмеров и профилей раньше проходил через приведение типа: запись
// revision_access без access давала «pass», finish_floor_level со state=finish
// без значения — тоже «pass», min_passage_mm=null превращался в ноль. Теперь
// вход проверяется до расчёта:
//   - ошибочные значения (не тот тип, не конечное число, вне диапазона,
//     неизвестное перечисление, пустые обязательные реквизиты) — McpError
//     INVALID_ARGUMENT с путём поля;
//   - допустимые пропуски (необязательные поля: допуск, угол открывания,
//     сторона навески, пороги профиля) остаются необязательными и дают
//     «unknown» с конкретным запросом — никогда не «pass».
import { McpError } from "../errors.ts";
import type {
  ItemRole, MeasureState, ScenarioProfile, Side, SurveyBase, SurveyEntry, SurveyRecord,
} from "./types.ts";
import type { CoordinationProfile } from "./coordination.ts";

const SIDES: Side[] = ["x+", "x-", "y+", "y-"];
const ROLES: ItemRole[] = [
  "table", "chair", "fridge", "dishwasher", "oven", "toilet", "sink", "bath",
  "shower", "washer", "riser", "waterspot", "ignore",
];
const STATES: MeasureState[] = ["rough", "finish"];
const KINDS = ["dimension", "door_swing", "elevation", "route_length", "engineer_param", "finish_floor_level", "revision_access", "chair_position"];

const MAX_ENTRIES = 2000;
const MAX_SCENARIOS = 64;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function fail(path: string, why: string): never {
  throw new McpError("INVALID_ARGUMENT", `аудит: неверный вход (${path}): ${why}`);
}

function obj(value: unknown, path: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) fail(path, "ожидается объект");
  return value as Record<string, unknown>;
}

function str(value: unknown, path: string, max = 256): string {
  if (typeof value !== "string" || value.trim() === "") fail(path, "ожидается непустая строка");
  if (value.length > max) fail(path, `строка длиннее ${max} символов`);
  return value;
}

function num(value: unknown, path: string, opts: { min?: number; minExclusive?: number; max?: number } = {}): number {
  if (typeof value !== "number" || !Number.isFinite(value)) fail(path, "ожидается конечное число");
  if (opts.minExclusive !== undefined && !(value > opts.minExclusive)) fail(path, `число должно быть больше ${opts.minExclusive}`);
  if (opts.min !== undefined && !(value >= opts.min)) fail(path, `число должно быть ≥ ${opts.min}`);
  if (opts.max !== undefined && !(value <= opts.max)) fail(path, `число должно быть ≤ ${opts.max}`);
  return value;
}

function optNum(value: unknown, path: string, opts: { min?: number; minExclusive?: number; max?: number } = {}): number | undefined {
  if (value === undefined) return undefined;
  return num(value, path, opts);
}

function oneOf<T extends string>(value: unknown, allowed: T[], path: string): T {
  if (typeof value !== "string" || !allowed.includes(value as T)) fail(path, `ожидается одно из: ${allowed.join(", ")}`);
  return value as T;
}

function strArray(value: unknown, path: string): string[] {
  if (!Array.isArray(value) || value.length === 0) fail(path, "ожидается непустой массив строк");
  return value.map((v, i) => str(v, `${path}[${i}]`, 128));
}

/** Обязательные реквизиты любой записи обмера: id, источник, дата, элемент. */
function base(raw: Record<string, unknown>, path: string): SurveyBase {
  const out: SurveyBase = {
    id: str(raw["id"], `${path}.id`, 128),
    source: str(raw["source"], `${path}.source`),
    date: str(raw["date"], `${path}.date`, 10),
    element: str(raw["element"], `${path}.element`, 128),
  };
  if (!DATE_RE.test(out.date)) fail(`${path}.date`, "ожидается дата ISO (YYYY-MM-DD)");
  if (raw["points"] !== undefined) {
    const pts = raw["points"];
    if (!Array.isArray(pts)) fail(`${path}.points`, "ожидается массив точек");
    out.points = pts.map((p, i) => {
      const pair = p;
      if (!Array.isArray(pair) || pair.length !== 2) fail(`${path}.points[${i}]`, "ожидается пара [x, y]");
      return [num(pair[0], `${path}.points[${i}][0]`), num(pair[1], `${path}.points[${i}][1]`)] as [number, number];
    });
  }
  if (raw["note"] !== undefined) out.note = str(raw["note"], `${path}.note`, 2000);
  return out;
}

function entry(raw: unknown, path: string): SurveyEntry {
  const r = obj(raw, path);
  const kind = r["kind"];
  if (typeof kind !== "string" || !KINDS.includes(kind)) fail(`${path}.kind`, `ожидается одно из: ${KINDS.join(", ")}`);
  const b = base(r, path);
  const state = (): MeasureState => oneOf(r["state"], STATES, `${path}.state`);
  switch (kind) {
    case "dimension":
      return {
        ...b, kind, quantity: oneOf(r["quantity"], ["width", "depth", "height"], `${path}.quantity`),
        value_mm: num(r["value_mm"], `${path}.value_mm`, { minExclusive: 0 }), state: state(),
      };
    case "door_swing": {
      const leaf = num(r["leaf_mm"], `${path}.leaf_mm`, { minExclusive: 0 });
      const swing = oneOf(r["swing"], ["hinged", "drop"], `${path}.swing`);
      const angle = optNum(r["open_angle_deg"], `${path}.open_angle_deg`, { minExclusive: 0, max: 180 });
      const hinge = r["hinge"] === undefined ? undefined : oneOf(r["hinge"], ["min", "max"], `${path}.hinge`);
      return angle === undefined
        ? { ...b, kind, front: oneOf(r["front"], SIDES, `${path}.front`), swing, leaf_mm: leaf, ...(hinge !== undefined ? { hinge } : {}) }
        : { ...b, kind, front: oneOf(r["front"], SIDES, `${path}.front`), swing, leaf_mm: leaf, open_angle_deg: angle, ...(hinge !== undefined ? { hinge } : {}) };
    }
    case "elevation":
      return {
        ...b, kind, role: oneOf(r["role"], ["outlet", "inlet"], `${path}.role`),
        value_mm: num(r["value_mm"], `${path}.value_mm`), datum: str(r["datum"], `${path}.datum`), state: state(),
      };
    case "route_length": {
      const riser = r["riser"] === undefined ? undefined : str(r["riser"], `${path}.riser`, 128);
      return riser === undefined
        ? { ...b, kind, value_mm: num(r["value_mm"], `${path}.value_mm`, { minExclusive: 0 }), state: state() }
        : { ...b, kind, value_mm: num(r["value_mm"], `${path}.value_mm`, { minExclusive: 0 }), state: state(), riser };
    }
    case "engineer_param":
      return {
        ...b, kind, slope: num(r["slope"], `${path}.slope`, { minExclusive: 0, max: 1 }),
        document: str(r["document"], `${path}.document`),
      };
    case "finish_floor_level":
      return {
        ...b, kind, value_mm: num(r["value_mm"], `${path}.value_mm`),
        datum: str(r["datum"], `${path}.datum`), state: state(),
      };
    case "revision_access":
      return { ...b, kind, access: oneOf(r["access"], ["open", "hatch", "closed", "none_present"], `${path}.access`) };
    case "chair_position": {
      const chair = r["chair"] === undefined ? undefined : str(r["chair"], `${path}.chair`, 128);
      const core = {
        ...b, kind, side: oneOf(r["side"], SIDES, `${path}.side`),
        offset_mm: num(r["offset_mm"], `${path}.offset_mm`),
        seat_width_mm: num(r["seat_width_mm"], `${path}.seat_width_mm`, { minExclusive: 0 }),
      };
      return chair === undefined ? core : { ...core, chair };
    }
  }
  fail(`${path}.kind`, "неподдержанный тип записи");
}

/** Запись обмеров и ограничений: структура, конечность, диапазоны, реквизиты. */
export function validateSurvey(raw: unknown): SurveyRecord {
  const r = obj(raw, "survey");
  const out: SurveyRecord = { id: str(r["id"], "survey.id", 128), entries: [] };
  if (!Array.isArray(r["entries"])) fail("survey.entries", "ожидается массив записей");
  if (r["entries"].length > MAX_ENTRIES) fail("survey.entries", `записей больше ${MAX_ENTRIES}`);
  out.entries = r["entries"].map((e, i) => entry(e, `survey.entries[${i}]`));
  const seen = new Set<string>();
  for (let i = 0; i < out.entries.length; i++) {
    const id = out.entries[i]!.id;
    if (seen.has(id)) fail(`survey.entries[${i}].id`, `повтор id записи «${id}»`);
    seen.add(id);
  }
  if (r["roles"] !== undefined) {
    const roles = obj(r["roles"], "survey.roles");
    const map: Record<string, ItemRole> = {};
    for (const [k, v] of Object.entries(roles)) map[k] = oneOf(v, ROLES, `survey.roles.${k}`);
    out.roles = map;
  }
  if (r["rooms"] !== undefined) {
    const rooms = obj(r["rooms"], "survey.rooms");
    out.rooms = {};
    if (rooms["kitchen"] !== undefined) out.rooms.kitchen = strArray(rooms["kitchen"], "survey.rooms.kitchen");
    if (rooms["bathroom"] !== undefined) out.rooms.bathroom = strArray(rooms["bathroom"], "survey.rooms.bathroom");
  }
  const tol = optNum(r["tolerance_mm"], "survey.tolerance_mm", { minExclusive: 0 });
  if (tol !== undefined) out.tolerance_mm = tol;
  return out;
}

/** Профили сценариев: явные пороги, без значений «по умолчанию». */
export function validateScenarios(raw: unknown): ScenarioProfile[] {
  if (!Array.isArray(raw)) fail("scenarios", "ожидается массив профилей");
  if (raw.length === 0) fail("scenarios", "нужен хотя бы один профиль сценария");
  if (raw.length > MAX_SCENARIOS) fail("scenarios", `профилей больше ${MAX_SCENARIOS}`);
  const out: ScenarioProfile[] = [];
  const seen = new Set<string>();
  raw.forEach((p, i) => {
    const r = obj(p, `scenarios[${i}]`);
    const id = str(r["id"], `scenarios[${i}].id`, 64);
    if (seen.has(id)) fail(`scenarios[${i}].id`, `повтор id сценария «${id}»`);
    seen.add(id);
    const sc: ScenarioProfile = { id, label: str(r["label"], `scenarios[${i}].label`) };
    if (r["basis"] !== undefined) sc.basis = str(r["basis"], `scenarios[${i}].basis`, 512);
    if (r["kitchen"] !== undefined) {
      const k = obj(r["kitchen"], `scenarios[${i}].kitchen`);
      const kit: ScenarioProfile["kitchen"] = {};
      const min = optNum(k["min_passage_mm"], `scenarios[${i}].kitchen.min_passage_mm`, { minExclusive: 0 });
      if (min !== undefined) kit.min_passage_mm = min;
      const pull = optNum(k["chair_pullout_mm"], `scenarios[${i}].kitchen.chair_pullout_mm`, { min: 0 });
      if (pull !== undefined) kit.chair_pullout_mm = pull;
      if (k["chair_sides"] !== undefined) {
        kit.chair_sides = strArray(k["chair_sides"], `scenarios[${i}].kitchen.chair_sides`).map((s, j) =>
          oneOf(s, SIDES, `scenarios[${i}].kitchen.chair_sides[${j}]`));
      }
      if (k["open_doors"] !== undefined) {
        const od = k["open_doors"];
        if (!Array.isArray(od)) fail(`scenarios[${i}].kitchen.open_doors`, "ожидается массив строк");
        // Пустой список допустим только здесь (этап 461, ревью №3): это явное
        // «проверять без открытых створок», а не отсутствие проверки.
        kit.open_doors = od.map((v, j) => str(v, `scenarios[${i}].kitchen.open_doors[${j}]`, 128));
      }
      const dtol = optNum(k["dimension_tolerance_mm"], `scenarios[${i}].kitchen.dimension_tolerance_mm`, { minExclusive: 0 });
      if (dtol !== undefined) kit.dimension_tolerance_mm = dtol;
      sc.kitchen = kit;
    }
    out.push(sc);
  });
  return out;
}

/**
 * Профиль координации (этап 468, часть 2): явные пороги, без значений
 * «по умолчанию». Все поля необязательны: пропуск порога даёт «unknown»
 * с запросом, никогда не «pass».
 */
export function validateCoordinationProfile(raw: unknown): CoordinationProfile {
  const r = obj(raw, "profile");
  const out: CoordinationProfile = { id: str(r["id"], "profile.id", 64) };
  if (r["label"] !== undefined) out.label = str(r["label"], "profile.label", 256);
  if (r["appliance"] !== undefined) {
    const a = obj(r["appliance"], "profile.appliance");
    const sec: CoordinationProfile["appliance"] = {};
    const s = optNum(a["socket_radius_mm"], "profile.appliance.socket_radius_mm", { minExclusive: 0 });
    if (s !== undefined) sec.socket_radius_mm = s;
    const w = optNum(a["water_radius_mm"], "profile.appliance.water_radius_mm", { minExclusive: 0 });
    if (w !== undefined) sec.water_radius_mm = w;
    const d = optNum(a["drain_radius_mm"], "profile.appliance.drain_radius_mm", { minExclusive: 0 });
    if (d !== undefined) sec.drain_radius_mm = d;
    out.appliance = sec;
  }
  if (r["furniture"] !== undefined) {
    const f = obj(r["furniture"], "profile.furniture");
    const sec: CoordinationProfile["furniture"] = {};
    const m = optNum(f["overlap_margin_mm"], "profile.furniture.overlap_margin_mm", { min: 0 });
    if (m !== undefined) sec.overlap_margin_mm = m;
    out.furniture = sec;
  }
  if (r["climate"] !== undefined) {
    const c = obj(r["climate"], "profile.climate");
    const sec: CoordinationProfile["climate"] = {};
    const s = optNum(c["socket_radius_mm"], "profile.climate.socket_radius_mm", { minExclusive: 0 });
    if (s !== undefined) sec.socket_radius_mm = s;
    const d = optNum(c["drain_radius_mm"], "profile.climate.drain_radius_mm", { minExclusive: 0 });
    if (d !== undefined) sec.drain_radius_mm = d;
    out.climate = sec;
  }
  if (r["floor_levels"] !== undefined) {
    const f = obj(r["floor_levels"], "profile.floor_levels");
    const sec: CoordinationProfile["floor_levels"] = {};
    const m = optNum(f["max_diff_mm"], "profile.floor_levels.max_diff_mm", { min: 0 });
    if (m !== undefined) sec.max_diff_mm = m;
    out.floor_levels = sec;
  }
  return out;
}
