// Мастера «Построить автоматически» — ДВУХФАЗНЫЕ (этап 488, фикс ревью 487):
//   preview (по умолчанию) — мастер исполняется в странице на синхронизированной
//   копии, рабочая модель и сайт НЕ меняются; ответ — полный дифф по всему проекту
//   (добавлено / удалено / перенесено / объединено) и preview_token
//   (хеш модели до + хеш результата);
//   mode:"apply" + preview_token — применяет ровно этот результат, если модель
//   не изменилась с preview (иначе STALE_PREVIEW); если дифф удаляет/переносит/
//   объединяет СУЩЕСТВУЮЩИЕ элементы — apply требует confirm_destructive:true.
//
//   water_auto_build  {nodes?, pipes?, room_ids?, mode?, preview_token?, confirm_destructive?} —
//     глобалы build_santeh_nodes()/build_santeh_pipes() (бандл 769);
//     room_ids — ТОЛЬКО фильтр отображения/проверки: если мастер затронул что-то
//     вне выбранных комнат — apply отказывает (OUT_OF_SCOPE_CHANGES) с перечнем,
//     без частичного применения (решение координатора 488 п.2);
//   shield_auto_build {shield_id, mode?, preview_token?, confirm_destructive?, voltage?, ...} —
//     window.$ShieldBuilder.build() — ДЕСТРУКТИВЕН: SHIELDS[id.shield].clear()
//     стирает рейки/модули/ввод/провода. Цель — уникальная пара (ключ записи
//     щитка + ID предмета); страница проверяет единственность, при
//     неоднозначности/коллизии — отказ до build (решение координатора 488 п.3).
//
// Здесь — чистые функции без сети. Оркестрация (prepareEditor → page.evaluate →
// preview/apply) — src/workspace.ts; страница — PAGE.waterAutoBuild /
// PAGE.shieldAutoBuild (src/editor/inject.js). Результат мастера — ЧЕРНОВИК, не
// проект: подбор автоматов/УЗО мастером не заменяет расчёт электропроектировщика
// (скил remont-normy, граница ответственности) — текст в описании и ответе.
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
/** Перенос существующего узла воды (бандл 769: e.props.pc=c). */
export type WaterMovedEntry = { id: string; name: string; room_id: string | null; from: { x: number; y: number } | null; to: { x: number; y: number } | null };
/** Объединение существующих узлов (бандл 769: ee.delete(),y.delete() — труба
 *  удалённого узла переходит к выжившему). */
export type WaterMergedEntry = { from_id: string; from_name: string; to_id: string; to_name: string };

type RawItem = { id?: string; name?: string; id_room?: string | null; santeh_parent_id?: string | null; pc?: { x?: number; y?: number } | null } | undefined;
type RawPipe = { id?: string; type?: string; length?: number; items?: Record<string, string> } | undefined;

const itemsOf = (m: Model): Record<string, RawItem> => ((m as unknown as Record<string, unknown>)["items"] ?? {}) as Record<string, RawItem>;
const pipesOf = (m: Model): Record<string, RawPipe> => ((m as unknown as Record<string, unknown>)["pipes"] ?? {}) as Record<string, RawPipe>;

const itemEntry = (id: string, it: RawItem): WaterItemEntry => ({
  id, name: String(it?.name ?? ""), room_id: it?.id_room ?? null, santeh_parent_id: it?.santeh_parent_id ?? null,
});
const pipeEntry = (id: string, p: RawPipe): WaterPipeEntry => ({
  id, type: String(p?.type ?? ""), length_m: typeof p?.length === "number" ? p.length : null, connected: Object.keys(p?.items ?? {}).length,
});

/**
 * Полный дифф воды base → result по ВСЕМУ проекту (не только выбранным комнатам),
 * по итоговым словарям модели (решение координатора 488 п.1; ревью 487 №7 —
 * счётчики считаются по финальным словарям, а не по спискам страницы):
 * добавлено (новые узлы/коллекторы/трубы), удалено (существующие сущности,
 * которых не стало), перенесено (существующие узлы воды со сменившимся pc),
 * объединено (существующий узел воды удалён, а его труба перешла к выжившему).
 */
export function waterDiff(base: Model, result: Model): {
  added_nodes: WaterItemEntry[];
  added_collectors: WaterItemEntry[];
  added_pipes: WaterPipeEntry[];
  removed_items: WaterItemEntry[];
  removed_pipes: WaterPipeEntry[];
  moved_nodes: WaterMovedEntry[];
  merged_nodes: WaterMergedEntry[];
} {
  const baseItems = itemsOf(base);
  const nextItems = itemsOf(result);
  const basePipes = pipesOf(base);
  const nextPipes = pipesOf(result);
  const addedNodes: WaterItemEntry[] = [];
  const addedCollectors: WaterItemEntry[] = [];
  const removedItems: WaterItemEntry[] = [];
  const movedNodes: WaterMovedEntry[] = [];
  for (const [id, it] of Object.entries(nextItems)) {
    const kind = classifyWaterItem(it?.name);
    if (!(id in baseItems)) {
      if (kind === "node") addedNodes.push(itemEntry(id, it));
      else if (kind === "collector") addedCollectors.push(itemEntry(id, it));
      continue;
    }
    if (kind === "node") {
      const a = baseItems[id];
      const from = a?.pc && typeof a.pc.x === "number" && typeof a.pc.y === "number" ? { x: a.pc.x, y: a.pc.y } : null;
      const to = it?.pc && typeof it.pc.x === "number" && typeof it.pc.y === "number" ? { x: it.pc.x, y: it.pc.y } : null;
      if (from && to && (from.x !== to.x || from.y !== to.y)) {
        movedNodes.push({ id, name: String(it?.name ?? ""), room_id: it?.id_room ?? null, from, to });
      }
    }
  }
  for (const [id, it] of Object.entries(baseItems)) {
    if (!(id in nextItems)) removedItems.push(itemEntry(id, it));
  }
  const addedPipes: WaterPipeEntry[] = [];
  for (const [id, p] of Object.entries(nextPipes)) {
    if (!(id in basePipes)) addedPipes.push(pipeEntry(id, p));
  }
  const removedPipes: WaterPipeEntry[] = [];
  for (const [id, p] of Object.entries(basePipes)) {
    if (!(id in nextPipes)) removedPipes.push(pipeEntry(id, p));
  }
  // объединение: существующий узел воды удалён, но его труба пережила — и теперь
  // ведёт к другому существующему узлу воды, к которому раньше не вела
  const mergedNodes: WaterMergedEntry[] = [];
  for (const removed of removedItems) {
    if (classifyWaterItem(removed.name) !== "node") continue;
    for (const [pid, bp] of Object.entries(basePipes)) {
      if (bp?.items === undefined || !Object.keys(bp.items).includes(removed.id)) continue;
      const np = nextPipes[pid];
      if (!np) continue;
      for (const vid of Object.keys(np.items ?? {})) {
        if (vid === removed.id) continue;
        if (nextItems[vid] && classifyWaterItem(nextItems[vid]?.name) === "node" && !(bp.items ?? {})[vid]) {
          mergedNodes.push({ from_id: removed.id, from_name: removed.name, to_id: vid, to_name: String(nextItems[vid]?.name ?? "") });
        }
      }
    }
  }
  return { added_nodes: addedNodes, added_collectors: addedCollectors, added_pipes: addedPipes, removed_items: removedItems, removed_pipes: removedPipes, moved_nodes: movedNodes, merged_nodes: mergedNodes };
}

export type WaterOutOfScope = { item_ids: string[]; pipe_ids: string[] };

/**
 * Скоуп room_ids — только проверка (решение координатора 488 п.2): перечисляет,
 * какие элементы диффа затронуты ВНЕ выбранных комнат — apply такой результат
 * отказывает целиком (OUT_OF_SCOPE_CHANGES), частичного применения нет.
 * Предмет — вне скоупа, если его id_room известен и не входит в список;
 * труба — если среди её вершин-предметов НЕТ вершины из выбранных комнат
 * (строгая проверка: труба, ведущая хоть одной вершиной наружу, затронула
 * внешнюю комнату — перечисляется в отказе).
 */
export function waterOutOfScope(
  result: Model,
  diff: ReturnType<typeof waterDiff>,
  roomIds: readonly string[],
): WaterOutOfScope {
  const scope = new Set(roomIds);
  const itemIds: string[] = [];
  const seen = new Set<string>();
  const checkItem = (e: { id: string; room_id: string | null }): void => {
    if (seen.has(e.id)) return;
    if (e.room_id !== null && !scope.has(e.room_id)) { itemIds.push(e.id); seen.add(e.id); }
  };
  for (const e of [...diff.added_nodes, ...diff.added_collectors, ...diff.removed_items]) checkItem(e);
  for (const e of diff.moved_nodes) checkItem(e);
  for (const e of diff.merged_nodes) {
    const it = itemsOf(result)[e.to_id];
    checkItem({ id: e.from_id, room_id: itemsOf(result)[e.from_id]?.id_room ?? null });
    checkItem({ id: e.to_id, room_id: it?.id_room ?? null });
  }
  const pipeIds: string[] = [];
  for (const p of [...diff.added_pipes, ...diff.removed_pipes]) {
    const pipe = pipesOf(result)[p.id] ?? { items: {} as Record<string, string> };
    let inScope = false;
    for (const vid of Object.keys(pipe.items ?? {})) {
      const room = itemsOf(result)[vid]?.id_room ?? null;
      if (room !== null && scope.has(room)) { inScope = true; break; }
    }
    if (!inScope) pipeIds.push(p.id);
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

// ---------- preview_token ----------

/**
 * Токен предпросмотра (решение координатора 488 п.1): хеш модели до + хеш
 * результата. apply принимает ровно этот результат, если модель не изменилась
 * с preview (иначе STALE_PREVIEW).
 */
export function wizardPreviewToken(kind: "water" | "shield", baseHash: string, resultHash: string): string {
  return `${kind}:${baseHash}:${resultHash}`;
}

export function parseWizardPreviewToken(token: string): { kind: "water" | "shield"; baseHash: string; resultHash: string } | null {
  const m = /^(water|shield):([0-9a-f]{16}):([0-9a-f]{16})$/.exec(token);
  if (!m) return null;
  return { kind: m[1] as "water" | "shield", baseHash: m[2]!, resultHash: m[3]! };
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

/**
 * Штатная начальная структура записи щитка (бандл 769): new_rails() — ровно одна
 * рейка {id, index:0} без модулей; init_inputs() — ровно один ввод {id, ports}
 * с тремя портами (shield_wire_earth/shield_wire_null/shield_wire_phase,
 * connected:0). clear() заменяет рейки на new_rails() и вводы на init_inputs(),
 * поэтому запись с такой структурой build() ничего пользовательского не стирает.
 * Ревью 487 №4: пустота определяется через эту структуру — добавленная пустая
 * рейка или лишний ввод делают щиток НЕПУСТЫМ (в will_delete).
 */
export function isInitialShieldStructure(shield: Record<string, unknown> | null | undefined): boolean {
  const s = shield ?? {};
  const rails = (s["rails"] ?? {}) as Record<string, Record<string, unknown>>;
  const railList = Object.values(rails);
  // 0 реек (записи ещё нет) или ровно 1 рейка без модулей — new_rails() бандла
  if (railList.length > 1) return false;
  for (const rail of railList) {
    const railKeys = Object.keys(rail).filter((k) => k !== "id");
    if (railKeys.some((k) => k !== "index")) return false;
    if (rail["index"] !== undefined && rail["index"] !== 0) return false;
    if (rail["modules"] !== undefined && Object.keys(rail["modules"] as object).length > 0) return false;
  }
  const inputs = (s["inputs"] ?? {}) as Record<string, Record<string, unknown>>;
  const inputList = Object.values(inputs);
  // 0 вводов или ровно один штатный ввод init_inputs() (земля/ноль/фаза, не подключены)
  if (inputList.length > 1) return false;
  for (const input of inputList) {
    // параметры ввода штатной структуры: index (порядок, 0) и phase (1 — единственная
    // фаза FAQ); эталон ui-ref-shield-* (284): редактор сериализует ввод с этими
    // полями — другие ключи/значения считаются пользовательскими данными
    const inputKeys = Object.keys(input).filter((k) => k !== "id" && k !== "ports");
    if (inputKeys.some((k) => k !== "index" && k !== "phase")) return false;
    if (input["index"] !== undefined && input["index"] !== 0) return false;
    if (input["phase"] !== undefined && input["phase"] !== 1) return false;
    const ports = input["ports"];
    if (!Array.isArray(ports) || ports.length !== 3) return false;
    const types = new Set<string>();
    for (const p of ports) {
      const rec = (p ?? {}) as Record<string, unknown>;
      const type = rec["type"];
      if (typeof type !== "string") return false;
      if (rec["connected"] !== 0) return false;
      types.add(type);
    }
    if (!(
      types.size === 3 &&
      types.has("shield_wire_earth") &&
      types.has("shield_wire_null") &&
      types.has("shield_wire_phase")
    )) return false;
  }
  return true;
}

/**
 * Пуст ли щиток (build() ничего пользовательского не сотрёт — will_delete:null):
 * нет модулей/проводов/шин/коллекторов И рейки/ввод — ровно штатная начальная
 * структура (isInitialShieldStructure). Ревью 487 №4: две пустые пользовательские
 * рейки — НЕ пусто; штатный новый щиток (1 рейка + 1 исходный ввод) — пусто.
 */
export function shieldIsEmpty(shield: Record<string, unknown> | null | undefined): boolean {
  const s = shield ?? {};
  const c = shieldContent(s);
  if (c.modules_total > 0 || c.wires > 0 || c.buses > 0 || c.collectors > 0) return false;
  return isInitialShieldStructure(s);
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
 * Цель мастера щитка — УНИКАЛЬНАЯ ПАРА (ключ записи щитка + ID предмета)
 * (решение координатора 488 п.3; ревью 487 №1): пара передаётся в страницу
 * вместе, страница проверяет единственность. Здесь — разрешение пары по
 * рабочей модели:
 *  - ref — ключ записи: пара (ref, shield_id записи); предмет обязан
 *    существовать и быть электрощитком; запись с полем id, не совпадающим
 *    с ключом, — SHIELD_AMBIGUOUS; вторая запись с тем же shield_id — тоже;
 *  - ref — id предмета-щитка: ровно одна запись с shield_id === ref (нет —
 *    SHIELD_AMBIGUOUS при нескольких; ни одной — пара с пустым ключом: запись
 *    создаёт редактор при restore, до normalize она доказанно пуста);
 *  - не электрощиток — INVALID_ARGUMENT; не найдено — NOT_FOUND.
 */
export function resolveShieldPair(model: Model, ref: string): { shield_key: string; item_id: string; shield: Record<string, unknown> | null } {
  const shields = (model.shields ?? {}) as Record<string, Record<string, unknown>>;
  const items = (model.items ?? {}) as Record<string, { name?: string }>;
  const ambiguous = (what: string): McpError =>
    new McpError("SHIELD_AMBIGUOUS", `щиток ${ref}: ${what} — укажите точную пару ключ записи + id предмета (model_get)`);
  if (shields[ref]) {
    const shield = shields[ref]!;
    const itemId = String(shield["shield_id"] ?? "");
    // коллизия ключа и поля id записи (ревью 487 №1)
    if (shield["id"] !== undefined && String(shield["id"]) !== ref) {
      throw ambiguous(`запись имеет id «${String(shield["id"])}», не совпадающий с ключом записи`);
    }
    // вторая запись с той же ссылкой на предмет
    const sameRef = Object.entries(shields).filter(([k, s]) => k !== ref && String(s["shield_id"] ?? "") === itemId);
    if (sameRef.length > 0) {
      throw ambiguous(`на один предмет ${itemId} ссылаются записи ${[ref, ...sameRef.map(([k]) => k)].join(", ")}`);
    }
    const item = items[itemId];
    if (!item) {
      throw ambiguous(`запись ссылается на предмет ${itemId}, которого нет в model.items`);
    }
    if (!isShieldItem(item as never)) {
      throw new McpError("INVALID_ARGUMENT", `предмет «${item.name}» не электрощиток (конструктор связан с предметами: electric_shield, electric_shield_internal, electric_shield_old)`);
    }
    return { shield_key: ref, item_id: itemId, shield };
  }
  const item = items[ref];
  if (!item) {
    throw new McpError("NOT_FOUND", `щиток ${ref} не найден: ни запись model.shields, ни предмет model.items с таким id`);
  }
  if (!isShieldItem(item as never)) {
    throw new McpError("INVALID_ARGUMENT", `предмет «${item.name}» не электрощиток (конструктор связан с предметами: electric_shield, electric_shield_internal, electric_shield_old)`);
  }
  const refs = Object.entries(shields).filter(([, s]) => String(s["shield_id"] ?? "") === ref);
  if (refs.length > 1) {
    throw ambiguous(`на один предмет ссылаются записи ${refs.map(([k]) => k).join(", ")}`);
  }
  if (refs.length === 1) {
    const [key, shield] = refs[0]!;
    if (shield["id"] !== undefined && String(shield["id"]) !== key) {
      throw ambiguous(`запись имеет id «${String(shield["id"])}», не совпадающий с ключом записи`);
    }
    return { shield_key: key, item_id: ref, shield };
  }
  // предмет есть, записи нет: редактор создаёт запись по умолчанию при restore
  // (SHIELDS.restore) — до normalize доказанно пусто; страницу пара уходит с
  // пустым ключом: страница находит единственную запись по shield_id
  return { shield_key: "", item_id: ref, shield: null };
}

/**
 * Умолчания DOM-диалога щитка (проба 486 читает фактические значения страницы;
 * здесь — встроенные умолчания на случай отсутствия диалога на странице):
 * единственная фаза (FAQ щитка), построение с УЗО, служебные модули включены.
 */
export const SHIELD_DIALOG_DEFAULTS = { voltage: true, socket: true, counter: true, phase: "1", type_build: "uzo" } as const;

/** Допустимые значения селектов диалога щитка (страница создаёт option только
 *  для них; фактическое прочитанное значение сверяется с запрошенным —
 *  ревью 487 №6). */
export const SHIELD_DIALOG_OPTIONS = { phase: ["1", "3"], type_build: ["uzo", "diff"] } as const;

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
  mode: "preview" | "apply";
  /** Токен предпросмотра — только в ответе preview. */
  preview_token?: string;
  built: { nodes: boolean; pipes: boolean };
  added_nodes: WaterItemEntry[];
  added_collectors: WaterItemEntry[];
  added_pipes: WaterPipeEntry[];
  removed_items: WaterItemEntry[];
  removed_pipes: WaterPipeEntry[];
  moved_nodes: WaterMovedEntry[];
  merged_nodes: WaterMergedEntry[];
  /** Затронуто вне выбранных комнат (room_ids) — только для preview с room_ids. */
  out_of_scope: WaterOutOfScope | null;
  warnings: string[];
  message: string;
};

export type ShieldAutoBuildResult = {
  mode: "preview" | "apply";
  preview_token?: string;
  shield_key: string;
  item_id: string;
  /** Что будет стёрто (null — щиток в штатной начальной структуре, стирать нечего). */
  will_delete: ShieldContent | null;
  /** Дифф удаляет существующие элементы — apply требует confirm_destructive:true. */
  destructive: boolean;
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
