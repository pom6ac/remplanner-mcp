// Мастера «Построить автоматически» (этап 486, план разведки .orca-reports/430-pro-scout.md п.4):
//   water_auto_build  {nodes?, pipes?, room_ids?} — глобалы редактора
//     build_santeh_nodes()/build_santeh_pipes() (кнопки #build_node_santeh_button /
//     #build_pipe_santeh_button; бандл 769) — узлы/водорозетки от сантехники, трубы
//     water_pipe/water_hot_pipe/drainage_pipe и коллекторы waterspot_collector от стояков;
//   shield_auto_build {shield_id, confirm_overwrite, voltage?, socket?, counter?, type_build?, phase?} —
//     window.$ShieldBuilder.build() (кнопка #build_electric_shield_button) — ДЕСТРУКТИВЕН:
//     SHIELDS[id.shield].clear() стирает рейки/модули/ввод/провода текущего щитка.
//
// Здесь — чистые функции без сети: классификация созданного, will_delete щитка,
// группировка модулей, фильтр room_ids. Оркестрация (prepareEditor → page.evaluate →
// забор копии в рабочую модель) — src/workspace.ts; страница — PAGE.waterAutoBuild /
// PAGE.shieldAutoBuild (src/editor/inject.js). Результат мастера — ЧЕРНОВИК, не проект:
// подбор автоматов/УЗО мастером не заменяет расчёт электропроектировщика (скил
// remont-normy, граница ответственности) — текст в описании инструмента и ответе.
import type { Model } from "./model/types.ts";
import { McpError } from "./errors.ts";
import { isShieldItem } from "./model/shield.ts";

// ---------- вода ----------

/** Ключ предупреждения мастера о стояках канализации (l10n auto_build_*). */
export type WaterWarningKey = string;

/**
 * Классификация созданного мастером предмета воды по имени каталога
 * (бандл 769: узлы — tools[name].santeh_data.item_name, коллектор — waterspot_collector;
 * комбинированные узлы — waterspot_drainage_cold_hot и т.п.).
 */
export function classifyWaterItem(name: string | null | undefined): "node" | "collector" | null {
  if (!name) return null;
  if (name === "waterspot_collector") return "collector";
  if (name.startsWith("waterspot_")) return "node";
  return null;
}

export type WaterItemEntry = { id: string; name: string; room_id: string | null; santeh_parent_id: string | null };
export type WaterPipeEntry = { id: string; type: string; length_m: number | null; connected: number };

/** Дифф воды: созданные узлы/коллекторы (items) и трубы (pipes) из модели ПОСЛЕ мастера. */
export function waterCreatedEntries(
  after: Model,
  createdItemIds: readonly string[],
  createdPipeIds: readonly string[],
): { nodes: WaterItemEntry[]; collectors: WaterItemEntry[]; pipes: WaterPipeEntry[] } {
  const nodes: WaterItemEntry[] = [];
  const collectors: WaterItemEntry[] = [];
  for (const id of createdItemIds) {
    const it = (after.items ?? {})[id] as { name?: string; id_room?: string | null; santeh_parent_id?: string | null } | undefined;
    const kind = classifyWaterItem(it?.name);
    if (kind === "node") nodes.push({ id, name: String(it?.name), room_id: it?.id_room ?? null, santeh_parent_id: it?.santeh_parent_id ?? null });
    else if (kind === "collector") collectors.push({ id, name: String(it?.name), room_id: it?.id_room ?? null, santeh_parent_id: null });
  }
  const pipes: WaterPipeEntry[] = [];
  for (const id of createdPipeIds) {
    const p = (after.pipes ?? {})[id] as { type?: string; length?: number; items?: Record<string, string> } | undefined;
    if (!p) continue;
    pipes.push({ id, type: String(p.type ?? ""), length_m: typeof p.length === "number" ? p.length : null, connected: Object.keys(p.items ?? {}).length });
  }
  return { nodes, collectors, pipes };
}

/**
 * Фильтр room_ids: id созданных предметов/труб ВНЕ перечисленных комнат (удаляются
 * после мастера). Мастер строит по всему проекту; скоуп реализуется откатом
 * созданного вне перечисленных комнат. Предмет — вне скоупа, если его id_room известен
 * и не входит в список; труба — если ни одна из её вершин-предметов не принадлежит
 * скоупу (труба между комнатами остаётся: она обслуживает скоуп).
 */
export function waterOutOfScope(
  after: Model,
  created: { nodes: WaterItemEntry[]; collectors: WaterItemEntry[]; pipes: WaterPipeEntry[] },
  createdPipeIds: readonly string[],
  roomIds: readonly string[],
): { item_ids: string[]; pipe_ids: string[] } {
  const scope = new Set(roomIds);
  const itemIds: string[] = [];
  for (const e of [...created.nodes, ...created.collectors]) {
    if (e.room_id !== null && !scope.has(e.room_id)) itemIds.push(e.id);
  }
  const pipeIds: string[] = [];
  for (const id of createdPipeIds) {
    const p = (after.pipes ?? {})[id] as { items?: Record<string, string> } | undefined;
    const vertexIds = Object.keys(p?.items ?? {});
    let inScope = vertexIds.length === 0; // труба без привязанных предметов — не трогаем
    for (const vid of vertexIds) {
      const it = (after.items ?? {})[vid] as { id_room?: string | null } | undefined;
      if (it?.id_room && scope.has(it.id_room)) { inScope = true; break; }
    }
    if (!inScope) pipeIds.push(id);
  }
  return { item_ids: itemIds, pipe_ids: pipeIds };
}

/** Валидация room_ids: несуществующая комната — NOT_FOUND (до вызова редактора). */
export function assertRoomsExist(model: Model, roomIds: readonly string[]): void {
  const rooms = (model.rooms2 ?? model.rooms1 ?? {}) as Record<string, unknown>;
  for (const id of roomIds) {
    if (!rooms[id]) {
      throw new McpError("NOT_FOUND", `комната ${id} не найдена в модели — room_ids принимает ключи rooms2 (model_get)`);
    }
  }
}

// ---------- щиток ----------

/** Счётчики содержимого записи щитка — перечень того, что сотрёт $ShieldBuilder.build(). */
export type ShieldContent = {
  rails: number;
  modules_total: number;
  modules_by_type: Record<string, number>;
  inputs: number;
  wires: number;
  buses: number;
  collectors: number;
};

export function shieldContent(shield: Record<string, unknown> | null | undefined): ShieldContent {
  const s = shield ?? {};
  const rails = (s["rails"] ?? {}) as Record<string, { modules?: Record<string, { type?: string; subtype?: string }> }>;
  const byType: Record<string, number> = {};
  let total = 0;
  for (const rail of Object.values(rails)) {
    for (const mod of Object.values(rail.modules ?? {})) {
      const t = String(mod.type ?? "?");
      byType[t] = (byType[t] ?? 0) + 1;
      total++;
    }
  }
  const count = (k: string): number => Object.keys((s[k] ?? {}) as object).length;
  return {
    rails: Object.keys(rails).length,
    modules_total: total,
    modules_by_type: byType,
    inputs: count("inputs"),
    wires: count("wires"),
    buses: count("buses"),
    collectors: count("collectors"),
  };
}

/** Пуст ли щиток (build() можно запускать без confirm_overwrite). */
export function shieldIsEmpty(c: ShieldContent): boolean {
  return c.modules_total === 0 && c.inputs === 0 && c.wires === 0 && c.buses === 0 && c.collectors === 0;
}

/** Короткая человекочитаемая строка содержимого для текста отказа WILL_DELETE. */
export function shieldContentSummary(c: ShieldContent): string {
  const parts: string[] = [];
  if (c.modules_total > 0) {
    const byType = Object.entries(c.modules_by_type).map(([t, n]) => `${t}×${n}`).join(", ");
    parts.push(`модули: ${c.modules_total} (${byType})`);
  }
  if (c.inputs > 0) parts.push(`ввод: ${c.inputs}`);
  if (c.wires > 0) parts.push(`провода: ${c.wires}`);
  if (c.buses > 0) parts.push(`шины: ${c.buses}`);
  if (c.collectors > 0) parts.push(`коллекторы: ${c.collectors}`);
  parts.push(`рейки: ${c.rails}`);
  return parts.join("; ");
}

/**
 * Запись щитка для мастера: по id записи (model.shields) или по id предмета-щитка
 * (как в редакторе — связь shield_id = items[].id). Предмет, не являющийся
 * электрощитком, — INVALID_ARGUMENT; несуществующий — NOT_FOUND.
 */
export function resolveShieldTarget(model: Model, ref: string): { shield: Record<string, unknown>; shield_key: string; item_id: string } {
  const shields = (model.shields ?? {}) as Record<string, Record<string, unknown>>;
  if (shields[ref]) {
    return { shield: shields[ref], shield_key: ref, item_id: String(shields[ref]["shield_id"] ?? ref) };
  }
  const item = (model.items ?? {})[ref] as { name?: string } | undefined;
  if (!item) {
    throw new McpError("NOT_FOUND", `щиток ${ref} не найден: ни запись model.shields, ни предмет model.items с таким id`);
  }
  if (!isShieldItem(item as never)) {
    throw new McpError("INVALID_ARGUMENT", `предмет «${item.name}» не электрощиток (конструктор связан с предметами: electric_shield, electric_shield_internal, electric_shield_old)`);
  }
  // запись по предмету (shield_id = items[].id, как в редакторе)
  for (const [key, shield] of Object.entries(shields)) {
    if (String(shield["shield_id"] ?? "") === ref) {
      return { shield, shield_key: key, item_id: ref };
    }
  }
  // предмет есть, записи нет: редактор создаёт запись по умолчанию при restore
  // (SHIELDS.restore) — мастер работает с ней; для гарда вернём пустой вид
  return { shield: { shield_id: ref, rails: {}, inputs: {}, wires: {}, buses: {}, collectors: {} }, shield_key: "", item_id: ref };
}

/**
 * Умолчания DOM-диалога щитка (проба 486 читает фактические значения страницы;
 * здесь — встроенные умолчания на случай отсутствия диалога на странице):
 * единственная фаза (FAQ щитка), построение с УЗО, служебные модули включены.
 */
export const SHIELD_DIALOG_DEFAULTS = { voltage: true, socket: true, counter: true, phase: "1", type_build: "uzo" } as const;

/** id всех модулей записи щитка (по рейкам). */
export function shieldModuleIds(shield: Record<string, unknown> | null | undefined): Set<string> {
  const rails = ((shield ?? {})["rails"] ?? {}) as Record<string, { modules?: Record<string, unknown> }>;
  const out = new Set<string>();
  for (const rail of Object.values(rails)) {
    for (const id of Object.keys(rail.modules ?? {})) out.add(id);
  }
  return out;
}

// ---------- результаты инструментов ----------

export type WaterAutoBuildResult = {
  built: { nodes: boolean; pipes: boolean };
  created_nodes: WaterItemEntry[];
  created_collectors: WaterItemEntry[];
  created_pipes: WaterPipeEntry[];
  removed_out_of_scope: { items: number; pipes: number };
  warnings: string[];
  message: string;
};

export type ShieldAutoBuildResult = {
  shield_id: string;
  item_id: string;
  /** Что было стёрто (null — щиток был пуст). */
  erased: ShieldContent | null;
  created_modules_total: number;
  removed_modules_total: number;
  modules_by_type_after: Record<string, number>;
  inputs: number;
  wires: number;
  buses: number;
  collectors: number;
  warnings: string[];
  message: string;
};
