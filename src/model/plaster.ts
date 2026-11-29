import type { Model, Point } from "./types.ts";
import { newId } from "./types.ts";
import { roundTenthMm as r2, cmToMm } from "./units.ts";
import { resolveRoom, liningEntryParts, type RoomRec, type RoomsMap } from "./finish.ts";
import { McpError } from "../errors.ts";

// Штукатурка и изоляция (листы «Штукатурка»/«Изоляция», этап 450 — план 430 п.1).
// Записи хранятся редактором в комнатах (rooms2, при листе init — rooms1):
//   plasters[i]/isolations[i] — массив по рёбрам комнаты (параллелен demolines,
//   элемент i = ребро i; пустая запись — {exist:false}); живая запись —
//   {exist:true, parts:{<id>: DecorLineBase.serialize}} (эталон живого клика 430d —
//   tests/fixtures/ui-ref-plaster-visual.json, бандл 769: class PlasterLining/
//   IsolationLining extends DecorLiningBase, name_object_decor "plasters"/"isolations");
//   plasters_ceilings[e] — записи зон потолка {exist:true, id, type, pc, polygon}
//   (class PlasterCeiling.serialize бандла). Скаты проёмов — отдельные словари
//   plasters_slopes/isolations_slopes (ключ привязан к скату) — инструментом этапа
//   450 не пишутся, редактор создаёт заглушки {exist:false} сам.
//
// Ключевой факт 450 (эксперимент шага 1, scripts/probes/450-plaster-save-experiment.ts):
// запись, написанная прямо в рабочую модель MCP, переживает normalize редактора и
// project_save (независимый loadModel — запись жива на сервере, reopen её сохраняет):
// сериализация комнат переносит записи дословно ($PlasterLining.serialize — записи
// без is_class копируются как есть, DecorLiningBase.serialize бандла).

/** Ключи apply-инструментов листа «Штукатурка» (10 ключей 430 п.1; все PRO). */
export const PLASTER_KINDS = [
  "plaster_visual", "plaster_full", "plaster_visual_ceiling", "plaster_full_ceiling",
] as const;

/** Ключи apply-инструментов листа «Изоляция» (430 п.1; все PRO). */
export const ISOLATION_KINDS = [
  "isolation_cotton", "isolation_penoplex", "isolation_zips",
  "isolation_soundline", "isolation_membrane", "isolation_roll",
] as const;

export type PlasterKind = (typeof PLASTER_KINDS)[number];
export type IsolationKind = (typeof ISOLATION_KINDS)[number];
export type PlasterIsolationScope = "room" | "wall";

/** Стеклянные/реечные рёбра — на них штукатурка/изоляция не ставится
 *  (skip_materials DecorLiningBase бандла: "a_glass","c_glass","c_bar"). */
export const LINING_SKIP_MATERIALS = ["a_glass", "c_glass", "c_bar"] as const;

const isCeilingKind = (kind: string): boolean => kind.endsWith("_ceiling");

function assertKind(kind: string, allowed: readonly string[], label: string): void {
  if (!(allowed as readonly string[]).includes(kind)) {
    throw new McpError("INVALID_ARGUMENT", `неизвестный ключ «${kind}» (${label}; допустимо: ${allowed.join(", ")})`);
  }
}

/** Ребро без координат/принадлежности — пропуск без записи (как ребро без
 *  demolines.IMAGE в редакторе: drawPlaster/drawIsolation пропускают). */
type EdgeRec = { p1?: Point; p2?: Point; pid?: string; length?: number };

function wallMaterialOf(model: Model, pid: string | undefined): string | undefined {
  if (!pid) return undefined;
  const w = model.walls?.[pid] as { material?: string } | undefined;
  return w?.material;
}

function partOf(kind: string, layer: number, edge: { p1: Point; p2: Point }, id: string): Record<string, unknown> {
  const line = { p1: { x: r2(edge.p1.x), y: r2(edge.p1.y) }, p2: { x: r2(edge.p2.x), y: r2(edge.p2.y) } };
  return {
    id,
    type: kind,
    layer,
    line: { p1: { ...line.p1 }, p2: { ...line.p2 } },
    line_wall: { p1: { ...line.p1 }, p2: { ...line.p2 } },
    distance: r2(Math.hypot(line.p2.x - line.p1.x, line.p2.y - line.p1.y)),
  };
}

export type LiningApplyParams = {
  scope: PlasterIsolationScope;
  wallId?: string;
  kind: string;
  /** Слой части (по умолчанию 1; редактор: слой из клика, у plaster/isolation — 1). */
  layer?: number;
};

export type LiningResult = { parts: number };

/** Рёбра контура комнаты: записи edges (с pid) или производные из полигона
 *  (офлайн-режим/кеш комнат без привязки — pid нет, метка стены null). */
function roomEdgesOf(room: RoomRec): EdgeRec[] {
  const edges = Array.isArray(room.edges) ? room.edges as EdgeRec[] : [];
  if (edges.length > 0) return edges;
  const poly = (room.polygon ?? room.points ?? []) as Point[];
  if (poly.length < 3) return [];
  return poly.map((p, i) => {
    const q = poly[(i + 1) % poly.length]!;
    return { p1: p, p2: q };
  });
}

/** Рёбра-цели для apply: scope=room — все рёбра (кроме стеклянных, как клик
 *  «на всю комнату» редактора); scope=wall — рёбра стороны wallId. */
function targetEdges(
  model: Model,
  room: RoomRec,
  params: { scope: PlasterIsolationScope; wallId?: string },
): Array<{ edge: EdgeRec; index: number }> {
  const edges = roomEdgesOf(room);
  if (params.scope === "wall") {
    if (!params.wallId) {
      throw new McpError("INVALID_ARGUMENT", "scope=wall требует wall_id (метка W<n> из model_get или id стены)");
    }
    const targets = edges.map((edge, index) => ({ edge, index })).filter(({ edge }) => edge.pid === params.wallId);
    if (targets.length === 0) {
      throw new McpError("INVALID_ARGUMENT", `комната не граничит со стеной ${params.wallId} (граничные стены — из model_get)`);
    }
    // тот же фильтр skip_materials, что у scope=room (ревью 452 №6: на стене
    // c_glass офлайн-вызов ставил часть; бандл проверяет материал поверхности)
    const allowed = targets.filter(({ edge }) =>
      edge.p1 !== undefined && edge.p2 !== undefined &&
      !LINING_SKIP_MATERIALS.includes((wallMaterialOf(model, edge.pid) ?? "") as never));
    if (allowed.length === 0) {
      throw new McpError("INVALID_ARGUMENT", `на стене ${params.wallId} штукатурка/изоляция не ставится (стеклянные и реечные стены пропускаются, как в редакторе)`);
    }
    return allowed;
  }
  return edges.map((edge, index) => ({ edge, index })).filter(({ edge }) => {
    if (!edge.p1 || !edge.p2) return false;
    return !LINING_SKIP_MATERIALS.includes((wallMaterialOf(model, edge.pid) ?? "") as never);
  });
}

function applyLining(
  model: Model,
  roomRef: string,
  containerKey: "plasters" | "isolations",
  allowed: readonly string[],
  params: LiningApplyParams,
): LiningResult {
  assertKind(params.kind, allowed, containerKey === "plasters" ? "штукатурка" : "изоляция");
  if (params.layer !== undefined && (!Number.isInteger(params.layer) || params.layer < 1 || params.layer > 2)) {
    throw new McpError("INVALID_ARGUMENT", "layer должен быть целым числом 1 или 2");
  }
  const layer = params.layer ?? 1;
  const { room } = resolveRoom(model, roomRef);
  if (isCeilingKind(params.kind)) {
    if (params.scope !== "room") {
      throw new McpError("INVALID_ARGUMENT", `потолочная штукатурка ${params.kind} ставится на комнату (scope=room), на отдельную стену не ставится`);
    }
    return { parts: applyCeilingEntry(room, containerKey === "plasters" ? "plasters_ceilings" : "isolations_ceilings", params.kind, ceilIdPrefix(containerKey)) };
  }
  const targets = targetEdges(model, room, params);
  if (targets.length === 0) {
    throw new McpError("INVALID_ARGUMENT", "в комнате нет рёбер для штукатурки/изоляции (стеклянные и реечные стены пропускаются, как в редакторе)");
  }
  let placed = 0;
  const arr = Array.isArray(room[containerKey]) ? [...(room[containerKey] as Array<Record<string, unknown>>)] : [];
  while (arr.length < roomEdgesOf(room).length) arr.push({ exist: false });
  for (const { edge, index } of targets) {
    if (!edge.p1 || !edge.p2) continue;
    const existing = arr[index] as { exist?: unknown; parts?: Record<string, Record<string, unknown>>; name?: unknown } | undefined;
    // части других слоёв сохраняются (union/split редактора), слой layer — заменяется;
    // короткая запись {exist:true, name} разворачивается в полноценную часть слоя 1
    // (ревью 452 №4: иначе apply слоя 2 стирал слой 1 короткой записи)
    const parts: Record<string, Record<string, unknown>> = {};
    for (const [pid, part] of Object.entries(liningEntryParts(existing, edge))) {
      if ((typeof part.layer === "number" ? part.layer : 1) !== layer) parts[pid] = part;
    }
    const id = `_${containerKey === "plasters" ? "pl" : "is"}${newId(8)}`;
    parts[id] = partOf(params.kind, layer, { p1: edge.p1, p2: edge.p2 }, id);
    arr[index] = { exist: true, parts };
    placed++;
  }
  room[containerKey] = arr;
  return { parts: placed };
}

const ceilIdPrefix = (containerKey: string): string => (containerKey === "plasters" ? "_pc" : "_ic");

/** Потолочная запись (PlasterCeiling.serialize: {exist, id, type, pc, polygon});
 *  зонированный потолок — запись в КАЖДУЮ зону (полигоны/pc зон сохраняются),
 *  как покрытие потолка setCeilingFinish. */
function applyCeilingEntry(
  room: RoomRec,
  key: "plasters_ceilings" | "isolations_ceilings",
  kind: string,
  idPrefix: string,
): number {
  const roomPoly = (room.polygon ?? room.points ?? []) as Point[];
  if (roomPoly.length < 3) {
    throw new McpError("INVALID_ARGUMENT", "у комнаты нет полигона — потолочная штукатурка не ставится");
  }
  const arr = Array.isArray(room[key]) ? [...(room[key] as Array<Record<string, unknown>>)] : [];
  let placed = 0;
  if (arr.length > 1) {
    // зоны потолка: полигон и pc каждой зоны сохраняются
    for (let i = 0; i < arr.length; i++) {
      const zone = arr[i]!;
      const poly = (Array.isArray(zone["polygon"]) ? zone["polygon"] : roomPoly) as Point[];
      if (poly.length < 3) continue;
      const id = `_${idPrefix}${newId(8)}`;
      arr[i] = {
        exist: true,
        id,
        type: kind,
        ...(zone["pc"] ? { pc: zone["pc"] } : { pc: room["pc"] ?? poly[0] }),
        polygon: poly.map((p) => ({ x: r2(p.x), y: r2(p.y) })),
      };
      placed++;
    }
  } else {
    const id = `_${idPrefix}${newId(8)}`;
    arr[0] = {
      exist: true,
      id,
      type: kind,
      ...(room["pc"] ? { pc: room["pc"] } : { pc: roomPoly[0] }),
      polygon: roomPoly.map((p) => ({ x: r2(p.x), y: r2(p.y) })),
    };
    placed = 1;
  }
  room[key] = arr;
  return placed;
}

function removeLining(
  model: Model,
  roomRef: string,
  containerKey: "plasters" | "isolations",
  params: { scope: PlasterIsolationScope; wallId?: string; layer?: number },
): LiningResult {
  const { room } = resolveRoom(model, roomRef);
  if (params.scope === "wall" && !params.wallId) {
    throw new McpError("INVALID_ARGUMENT", "scope=wall требует wall_id (метка W<n> из model_get или id стены)");
  }
  const edges = roomEdgesOf(room);
  const arr = Array.isArray(room[containerKey]) ? [...(room[containerKey] as Array<Record<string, unknown>>)] : [];
  while (arr.length < edges.length) arr.push({ exist: false });
  let removed = 0;
  for (let i = 0; i < edges.length; i++) {
    if (params.scope === "wall" && edges[i]!.pid !== params.wallId) continue;
    if (arr[i]!["exist"] !== true) continue;
    if (params.layer !== undefined) {
      // короткая запись {exist:true, name} видна как часть слоя 1 (ревью 452 №4)
      const parts = liningEntryParts(arr[i], edges[i]);
      const kept = Object.entries(parts).filter(([, p]) => (typeof p.layer === "number" ? p.layer : 1) !== params.layer);
      if (kept.length === Object.keys(parts).length) continue; // слоя на ребре нет
      if (kept.length === 0) {
        arr[i] = { exist: false };
      } else {
        arr[i] = { exist: true, parts: Object.fromEntries(kept) };
      }
    } else {
      arr[i] = { exist: false };
    }
    removed++;
  }
  // без снятых записей модель не меняется (атомарность отказа: набивка скелетами
  // пустых записей — не правка пользователя)
  if (removed > 0) room[containerKey] = arr;
  return { parts: removed };
}

function removeCeilingEntry(room: RoomRec, key: "plasters_ceilings" | "isolations_ceilings"): number {
  const arr = Array.isArray(room[key]) ? [...(room[key] as Array<Record<string, unknown>>)] : [];
  let removed = 0;
  for (let i = 0; i < arr.length; i++) {
    const rec = arr[i] as Record<string, unknown> | undefined;
    if (!rec || rec["exist"] !== true) continue; // пустые зоны не трогаются (ревью 452 №5)
    // PlasterCeiling.delete бандла сохраняет polygon ТОЛЬКО удаляемой зоны:
    // снимается живая запись, полигон остаётся её собственным — не полигоном всей
    // комнаты (иначе следующий apply наносил покрытие комнаты дважды)
    const ownPoly = Array.isArray(rec["polygon"])
      ? rec["polygon"] as Point[]
      : (room.polygon ?? room.points ?? []) as Point[];
    const poly = ownPoly.length >= 3 ? ownPoly.map((p) => ({ x: r2(p.x), y: r2(p.y) })) : undefined;
    arr[i] = { exist: false, ...(poly ? { polygon: poly } : {}) };
    removed++;
  }
  // без снятых записей модель не меняется (атомарность отказа)
  if (removed > 0) room[key] = arr;
  return removed;
}

// ---------- публичный слой: штукатурка ----------

/** Нанести штукатурку (лист «Штукатурка»; PRO): scope=room — все рёбра комнаты
 *  (кроме стеклянных/реечных, как клик «на всю комнату») или потолок комнаты;
 *  scope=wall — рёбра стороны стены. kind — ключ инструмента
 *  (plaster_visual/plaster_full/plaster_visual_ceiling/plaster_full_ceiling). */
export function applyPlaster(model: Model, roomRef: string, params: LiningApplyParams): LiningResult {
  return applyLining(model, roomRef, "plasters", PLASTER_KINDS, params);
}

/** Снять штукатурку комнаты: со всех рёбер И потолка (scope=room; ластик обоих
 *  листов снимает всё нанесённое — клик-семантика 430b, находка живой пробы 450
 *  прогон 1: потолочная запись без этого оставалась живой) или только со стороны
 *  стены (scope=wall; потолочные записи не привязаны к стене — не трогаются).
 *  layer — снять только слой настенных частей. Нет ни одной снятой записи — отказ. */
export function removePlaster(model: Model, roomRef: string, params: { scope: PlasterIsolationScope; wallId?: string; layer?: number }): LiningResult {
  // wall_id вместе с scope=room — несовместимый вызов: scope=room снимает со ВСЕХ
  // сторон и потолка, и молчаливое расширение снятия (ревью 452 №7) запрещено —
  // отказ до изменения модели
  if (params.scope === "room" && params.wallId !== undefined) {
    throw new McpError("INVALID_ARGUMENT", "wall_id допустим только с scope=wall (scope=room снимает штукатурку со всех сторон и потолка комнаты; точечное снятие — scope=wall)");
  }
  const { room } = resolveRoom(model, roomRef);
  const walls = removeLining(model, roomRef, "plasters", params).parts;
  // потолок снимается только полным снятием (layer относится к настенным частям)
  const ceiling = params.scope === "room" && params.layer === undefined ? removeCeilingEntry(room, "plasters_ceilings") : 0;
  if (walls + ceiling === 0) {
    const where = params.scope === "wall" ? ` на стене ${params.wallId}` : "";
    throw new McpError("INVALID_ARGUMENT", `у комнаты нет штукатурки${where} (текущее — model_get)`);
  }
  return { parts: walls + ceiling };
}

/** Нанести изоляцию (лист «Изоляция»; PRO): те же scope-правила. */
export function applyIsolation(model: Model, roomRef: string, params: LiningApplyParams): LiningResult {
  return applyLining(model, roomRef, "isolations", ISOLATION_KINDS, params);
}

/** Снять изоляцию комнаты: со всех рёбер или только со стороны стены.
 *  Нет записей — отказ. */
export function removeIsolation(model: Model, roomRef: string, params: { scope: PlasterIsolationScope; wallId?: string; layer?: number }): LiningResult {
  // та же несовместимость wall_id + scope=room (ревью 452 №7)
  if (params.scope === "room" && params.wallId !== undefined) {
    throw new McpError("INVALID_ARGUMENT", "wall_id допустим только с scope=wall (scope=room снимает изоляцию со всех сторон комнаты; точечное снятие — scope=wall)");
  }
  const removed = removeLining(model, roomRef, "isolations", params).parts;
  if (removed === 0) {
    const where = params.scope === "wall" ? ` на стене ${params.wallId}` : "";
    throw new McpError("INVALID_ARGUMENT", `у комнаты нет изоляции${where} (текущее — model_get)`);
  }
  return { parts: removed };
}

// ---------- компактный вывод для model_get ----------

export type LiningPartView = { wall: string | null; type: string; layer: number };

/** Части штукатурки/изоляции комнаты в компактном виде (стены — метки W<n>).
 *  wallLabel — та же функция меток, что у model_get (index в walls + 1). */
export function liningPartsOfRoom(
  model: Model,
  room: RoomRec,
  containerKey: "plasters" | "isolations",
  wallLabel: (pid: string | undefined) => string | null,
): LiningPartView[] {
  const edges = roomEdgesOf(room);
  const arr = Array.isArray(room[containerKey]) ? room[containerKey] as Array<Record<string, unknown>> : [];
  const out: LiningPartView[] = [];
  for (let i = 0; i < arr.length; i++) {
    const rec = arr[i] as { exist?: unknown; parts?: Record<string, Record<string, unknown>>; name?: unknown } | undefined;
    if (!rec || rec.exist !== true) continue;
    // короткая запись {exist:true, name} видна как часть слоя 1 (ревью 452 №4)
    for (const part of Object.values(liningEntryParts(rec, edges[i]))) {
      if (typeof part.type !== "string") continue;
      out.push({
        wall: wallLabel(edges[i]?.pid),
        type: part.type,
        layer: typeof part.layer === "number" ? part.layer : 1,
      });
    }
  }
  return out;
}

export type CeilingLiningView = { type: string; zones: number };

/** Потолочная штукатурка/изоляция комнаты (по зонам). */
export function ceilingLiningOfRoom(room: RoomRec, key: "plasters_ceilings" | "isolations_ceilings"): CeilingLiningView | null {
  const arr = Array.isArray(room[key]) ? room[key] as Array<Record<string, unknown>> : [];
  const types = new Set<string>();
  let zones = 0;
  for (const rec of arr) {
    if ((rec as Record<string, unknown> | undefined)?.exist !== true) continue;
    const type = (rec as Record<string, unknown>)["type"];
    if (typeof type !== "string") continue;
    types.add(type);
    zones++;
  }
  if (zones === 0) return null;
  // разные типы по зонам не сворачиваются — выводится первый и число зон
  return { type: [...types].join(" | "), zones };
}

/** Длина стороны в мм — для описаний/ответов (мм-формат публичного API). */
export function edgeLengthMm(edge: EdgeRec): number {
  if (!edge.p1 || !edge.p2) return 0;
  return Math.round(cmToMm(Math.hypot(edge.p2.x - edge.p1.x, edge.p2.y - edge.p1.y)));
}
