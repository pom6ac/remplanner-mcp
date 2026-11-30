// Мастера «Построить автоматически» — ТОЛЬКО ПРЕДПРОСМОТР (этап 491, решение
// координатора по ревью 490): мастера исполняются в ОТДЕЛЬНОЙ одноразовой
// странице (новый контекст того же браузера с той же сессией, модель-копия),
// которая закрывается в finally; общая страница редактора MCP не используется,
// рабочая модель и сайт НЕ меняются. Применения результата мастером НЕТ:
// ответ — ПРЕДЛОЖЕНИЕ (что мастер добавил бы/удалил/перенёс, по всему проекту,
// без фильтров) и подсказка, какими существующими инструментами MCP это
// воспроизвести (item_add/pipe_add — вода; shield_* — модули щитка).
//
//   water_auto_build_preview  {nodes?, pipes?} — глобалы build_santeh_nodes()/
//     build_santeh_pipes() (бандл 769);
//   shield_auto_build_preview {shield_id, voltage?, ...} — window.$ShieldBuilder.build().
//
// Здесь — чистые функции без сети. Оркестрация (одноразовая страница →
// page.evaluate) — src/workspace.ts; страница — PAGE.waterAutoBuild /
// PAGE.shieldAutoBuild (src/editor/inject.js). Результат мастера — ЧЕРНОВИК, не
// проект: подбор автоматов/УЗО мастером не заменяет расчёт электропроектировщика
// (скил remont-normy, граница ответственности) — текст в описании и ответе.
import type { Model } from "./model/types.ts";
import { MODEL_ENTITY_COLLECTIONS } from "./model/collections.ts";
import { McpError } from "./errors.ts";
import { isShieldItem } from "./model/shield.ts";

// ---------- вода ----------

/**
 * Каноническая строка записи для сверок диффа (493): редактор при round-trip
 * (restore → localSave → copy('server')) меняет порядок ключей и даёт шум
 * координат ~1e-4 см (этап 382) — байтовое JSON-сравнение даёт ложные
 * «изменения» (проба 493-1: 40 ложных необъяснённых изменений у мастера без
 * работы). Сравнение — по ключам с сортировкой, числа округляются до 1e-2.
 */
function canonRec(v: unknown): string {
  const walk = (x: unknown): unknown => {
    if (typeof x === "number") return Math.round(x * 100) / 100;
    if (Array.isArray(x)) return x.map(walk);
    if (x !== null && typeof x === "object") {
      const src = x as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const k of Object.keys(src).sort()) out[k] = walk(src[k]);
      return out;
    }
    return x;
  };
  return JSON.stringify(walk(v));
}

const recEq = (a: unknown, b: unknown): boolean => canonRec(a) === canonRec(b);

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
/** Перенос существующего узла/коллектора воды (бандл 769: e.props.pc=c;
 *  493 №3 — перенос коллектора тоже учитывается). */
export type WaterMovedEntry = { id: string; name: string; room_id: string | null; from: { x: number; y: number } | null; to: { x: number; y: number } | null };
/** Объединение существующих узлов (бандл 769: ee.delete(),y.delete() — труба
 *  удалённого узла переходит к выжившему). */
export type WaterMergedEntry = { from_id: string; from_name: string; to_id: string; to_name: string };
/** Изменённая запись трубы с прежним id (493 №3: смена концов/состава при том
 *  же id не видна в списках добавления/удаления). */
export type WaterUnexplainedEntry = { collection: string; id: string };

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
 * которых не стало), перенесено (существующие узлы И коллекторы воды со
 * сменившимся pc — 493 №3), объединено (существующий узел воды удалён, а его
 * труба перешла к выжившему). 493 №3: changed_pipes — изменённые записи труб
 * с прежним id (смена концов/состава), unexplained — прочие необъяснённые
 * изменения (запись с тем же ключом, содержимое которой дифф воды не объясняет,
 * включая коллекции вне items/pipes) — предложение с такими изменениями
 * помечается «может быть неполным».
 */
export function waterDiff(base: Model, result: Model): {
  added_nodes: WaterItemEntry[];
  added_collectors: WaterItemEntry[];
  added_pipes: WaterPipeEntry[];
  changed_pipes: WaterPipeEntry[];
  removed_items: WaterItemEntry[];
  removed_pipes: WaterPipeEntry[];
  moved_nodes: WaterMovedEntry[];
  merged_nodes: WaterMergedEntry[];
  unexplained: WaterUnexplainedEntry[];
} {
  const baseItems = itemsOf(base);
  const nextItems = itemsOf(result);
  const basePipes = pipesOf(base);
  const nextPipes = pipesOf(result);
  const addedNodes: WaterItemEntry[] = [];
  const addedCollectors: WaterItemEntry[] = [];
  const removedItems: WaterItemEntry[] = [];
  const movedNodes: WaterMovedEntry[] = [];
  const unexplained: WaterUnexplainedEntry[] = [];
  for (const [id, it] of Object.entries(nextItems)) {
    const kind = classifyWaterItem(it?.name);
    if (!(id in baseItems)) {
      if (kind === "node") addedNodes.push(itemEntry(id, it));
      else if (kind === "collector") addedCollectors.push(itemEntry(id, it));
      continue;
    }
    const a = baseItems[id];
    const from = a?.pc && typeof a.pc.x === "number" && typeof a.pc.y === "number" ? { x: a.pc.x, y: a.pc.y } : null;
    const to = it?.pc && typeof it.pc.x === "number" && typeof it.pc.y === "number" ? { x: it.pc.x, y: it.pc.y } : null;
    // 493 №3: перенос существующего узла ИЛИ коллектора (смена pc при том же id)
    if ((kind === "node" || kind === "collector") && from && to && (from.x !== to.x || from.y !== to.y)) {
      movedNodes.push({ id, name: String(it?.name ?? ""), room_id: it?.id_room ?? null, from, to });
    }
    // прочие изменения существующей записи (не объяснённые переносом) —
    // предупреждение о неполном предложении (493 №3); сравнение каноническое
    if (!recEq(a, it) && !movedNodes.some((m) => m.id === id)) {
      unexplained.push({ collection: "items", id });
    }
  }
  for (const [id, it] of Object.entries(baseItems)) {
    if (!(id in nextItems)) removedItems.push(itemEntry(id, it));
  }
  const addedPipes: WaterPipeEntry[] = [];
  for (const [id, p] of Object.entries(nextPipes)) {
    if (!(id in basePipes)) addedPipes.push(pipeEntry(id, p));
  }
  // 493 №3: изменённые записи труб — смена концов/состава при том же id
  // (списки добавления/удаления при этом пусты); сравнение каноническое
  const changedPipes: WaterPipeEntry[] = [];
  for (const [id, p] of Object.entries(nextPipes)) {
    const bp = basePipes[id];
    if (!bp) continue;
    if (!recEq(bp, p)) changedPipes.push(pipeEntry(id, p));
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
  // 493 №3: прочие необъяснённые изменения ВНЕ items/pipes — записи с тем же
  // ключом и изменившимся содержимым в коллекциях реестра сущностей
  // (MODEL_ENTITY_COLLECTIONS, сверка по id такие изменения пропускала).
  // Служебные поля blob-а вне реестра (session/logs/params/version/…) — не
  // сущности предложения и не сканируются; сравнение каноническое (шум
  // round-trip редактора не считается изменением)
  const baseAny = base as unknown as Record<string, unknown>;
  const nextAny = result as unknown as Record<string, unknown>;
  for (const coll of MODEL_ENTITY_COLLECTIONS) {
    if (coll === "items" || coll === "pipes") continue;
    const a = baseAny[coll];
    const b = nextAny[coll];
    if (a === undefined && b === undefined) continue;
    if (a !== null && b !== null && typeof a === "object" && typeof b === "object" && !Array.isArray(a) && !Array.isArray(b)) {
      const ra = a as Record<string, unknown>;
      const rb = b as Record<string, unknown>;
      for (const id of Object.keys(rb)) {
        if (id in ra && !recEq(ra[id], rb[id])) unexplained.push({ collection: coll, id });
      }
    } else if (!recEq(a, b)) {
      unexplained.push({ collection: coll, id: "" });
    }
  }
  return { added_nodes: addedNodes, added_collectors: addedCollectors, added_pipes: addedPipes, changed_pipes: changedPipes, removed_items: removedItems, removed_pipes: removedPipes, moved_nodes: movedNodes, merged_nodes: mergedNodes, unexplained };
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
    // ревью 490 №4: штатный рейка сериализуется с ключом modules (пустой словарь
    // у новой рейки, эталон ui-ref-shield-empty.json) — пустой modules не делает
    // щиток непустым, наполнение делает
    if (railKeys.some((k) => k !== "index" && k !== "modules")) return false;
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

/** Короткая человекочитаемая строка содержимого записи щитка (will_delete в ответе
 *  предпросмотра: что мастер стёр бы в текущей записи). */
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
 * (решение координатора 488 п.3; ревью 487 №1; 493 №4): пара передаётся в
 * страницу вместе, страница проверяет единственность. Здесь — разрешение пары
 * по рабочей модели, ОБА пространства id (493 №4): ref может означать и ключ
 * записи A→B, и предмет A с записью C→A — при двух РАЗНЫХ парах SHIELD_AMBIGUOUS,
 * одинаковая пара возвращается как выбранная.
 *  - ref — ключ записи: предмет обязан существовать и быть электрощитком;
 *    запись с полем id, не совпадающим с ключом, — SHIELD_AMBIGUOUS; вторая
 *    запись с тем же shield_id — тоже;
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
  const notShield = (item: { name?: string }): McpError =>
    new McpError("INVALID_ARGUMENT", `предмет «${item.name}» не электрощиток (конструктор связан с предметами: electric_shield, electric_shield_internal, electric_shield_old)`);
  // пространство 1: ref — ключ записи щитка
  const byKey = (): { shield_key: string; item_id: string; shield: Record<string, unknown> } => {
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
      throw notShield(item);
    }
    return { shield_key: ref, item_id: itemId, shield };
  };
  // пространство 2: ref — id предмета-щитка
  const byItem = (): { shield_key: string; item_id: string; shield: Record<string, unknown> | null } => {
    const item = items[ref]!;
    if (!isShieldItem(item as never)) {
      throw notShield(item);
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
  };
  const inShields = ref in shields;
  const inItems = ref in items;
  // 493 №4: оба пространства id — при двух РАЗНЫХ парах отказ, при одинаковой —
  // выбранная пара
  if (inShields && inItems) {
    const a = byKey();
    const b = byItem();
    if (a.shield_key !== b.shield_key || a.item_id !== b.item_id) {
      throw ambiguous(
        `идентификатор означает две разные пары: запись «${a.shield_key}» → предмет «${a.item_id}» и предмет «${b.item_id}» с записью «${b.shield_key || "<новая запись>"}»`,
      );
    }
    return a;
  }
  if (inShields) return byKey();
  if (inItems) return byItem();
  throw new McpError("NOT_FOUND", `щиток ${ref} не найден: ни запись model.shields, ни предмет model.items с таким id`);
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
  built: { nodes: boolean; pipes: boolean };
  added_nodes: WaterItemEntry[];
  added_collectors: WaterItemEntry[];
  added_pipes: WaterPipeEntry[];
  /** Изменённые записи труб с прежним id (смена концов/состава, 493 №3). */
  changed_pipes: WaterPipeEntry[];
  removed_items: WaterItemEntry[];
  removed_pipes: WaterPipeEntry[];
  moved_nodes: WaterMovedEntry[];
  merged_nodes: WaterMergedEntry[];
  /** Прочие необъяснённые изменения (493 №3) — предложение может быть неполным. */
  unexplained: WaterUnexplainedEntry[];
  /** Заблокировано запросов-записей из одноразовой страницы (гад записи, 491). */
  blocked_writes: number;
  warnings: string[];
  message: string;
};

export type ShieldAutoBuildResult = {
  shield_key: string;
  item_id: string;
  /** Что мастер стёр бы в текущей записи (null — щиток в штатной начальной
   *  структуре, стирать нечего). */
  will_delete: ShieldContent | null;
  created_modules_total: number;
  removed_modules_total: number;
  modules_by_type_after: Record<string, number>;
  inputs: number;
  wires: number;
  buses: number;
  collectors: number;
  /** Заблокировано запросов-записей из одноразовой страницы (гад записи, 491). */
  blocked_writes: number;
  warnings: string[];
  message: string;
};
