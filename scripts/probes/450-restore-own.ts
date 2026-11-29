// 450 — восстановление записей штукатурки/изоляции ТОЛЬКО по захваченным ID
// (blocker 452 №1): журнал ID до записи, снятие своих частей/зон по ID, никаких
// очисток слотов целиком; части и зоны, существовавшие до пробы, сохраняются
// (юнит-тест tests/unit/453-review-fixes.test.ts — фикстура с чужой частью на
// соседней стене). Модуль без сети.
import type { Model } from "../../src/model/types.ts";

export type LiningKey = "plasters" | "isolations" | "plasters_ceilings" | "isolations_ceilings";

const CEILING_KEYS: readonly string[] = ["plasters_ceilings", "isolations_ceilings"];

/** Живые ID слотов контейнера комнаты: у стен — ключи parts; у потолка — id живой
 *  зоны; у короткой записи {exist:true, name} — маркер «name:<kind>». */
export function aliveIdsOf(model: Model, rid: string, key: LiningKey): Map<number, string[]> {
  const out = new Map<number, string[]>();
  const room = ((model.rooms2 ?? {}) as Record<string, Record<string, unknown>>)[rid];
  if (!room) return out;
  const arr = Array.isArray(room[key]) ? room[key] as Array<Record<string, unknown>> : [];
  for (let i = 0; i < arr.length; i++) {
    const rec = arr[i] as Record<string, unknown> | undefined;
    if (!rec || rec["exist"] !== true) continue;
    if (CEILING_KEYS.includes(key)) {
      if (typeof rec["id"] === "string" && rec["id"] !== "") out.set(i, [rec["id"]]);
      continue;
    }
    const ids = Object.keys((rec["parts"] ?? {}) as Record<string, unknown>);
    if (ids.length > 0) out.set(i, ids);
    else if (typeof rec["name"] === "string" && rec["name"] !== "") out.set(i, [`name:${rec["name"]}`]);
  }
  return out;
}

export type OwnRecord = { key: LiningKey; index: number; ids: string[]; original?: Record<string, unknown> };

/** Разница живых ID слота до/после записи — журнал СВОИХ записей (index —
 *  информационный; restore ищет ID по всем слотам контейнера). beforeEntries —
 *  ИСХОДНЫЕ записи слотов (entriesOf до записи, ревью 456 №1): затронутые рёбра
 *  запоминаются вместе с прежними частями, откат восстанавливает исходную запись
 *  целиком, а не только удаляет новые ID. */
export function captureOwn(
  before: Map<number, string[]>,
  after: Map<number, string[]>,
  key: LiningKey,
  beforeEntries?: Map<number, Record<string, unknown>>,
): OwnRecord[] {
  const out: OwnRecord[] = [];
  for (const [index, afterIds] of after) {
    const beforeSet = new Set(before.get(index) ?? []);
    const fresh = afterIds.filter((id) => !beforeSet.has(id));
    if (fresh.length > 0) {
      const original = beforeEntries?.get(index);
      out.push({ key, index, ids: fresh, ...(original !== undefined ? { original: structuredClone(original) } : {}) });
    }
  }
  return out;
}

/** Исходные записи слотов контейнера комнаты (снимок до записи — ревью 456 №1). */
export function entriesOf(model: Model, rid: string, key: LiningKey): Map<number, Record<string, unknown>> {
  const out = new Map<number, Record<string, unknown>>();
  const room = ((model.rooms2 ?? {}) as Record<string, Record<string, unknown>>)[rid];
  const arr = room && Array.isArray(room[key]) ? room[key] as Array<Record<string, unknown>> : [];
  for (let i = 0; i < arr.length; i++) {
    const rec = arr[i] as Record<string, unknown> | undefined;
    if (rec) out.set(i, structuredClone(rec));
  }
  return out;
}

/** Гард пустых целей (ревью 456 №1): apply scope=wall затрагивает ВСЕ рёбра
 *  с этим pid, а не только первое — по каждому целевому ребру с живой записью
 *  возвращается проблема (отказ до первого save, пока цель не пуста на всех
 *  рёбрах стены). */
export function targetEdgeProblems(
  model: Model,
  rid: string,
  wallPid: string,
  key: "plasters" | "isolations",
  noun: string,
): string[] {
  const room = ((model.rooms2 ?? {}) as Record<string, Record<string, unknown>>)[rid];
  const edges = room && Array.isArray(room["edges"]) ? room["edges"] as Array<{ pid?: string }> : [];
  if (edges.length === 0) return [];
  const alive = aliveIdsOf(model, rid, key);
  const out: string[] = [];
  for (let i = 0; i < edges.length; i++) {
    if (edges[i]!.pid !== wallPid) continue;
    const ids = alive.get(i) ?? [];
    if (ids.length > 0) out.push(`${noun} на целевом ребре ${i} стены (${ids.join(", ")})`);
  }
  return out;
}

/** Снятие СВОИХ записей по журналу: из parts удаляются только свои ID (части
 *  других слоёв и чужие записи сохраняются), пустая запись → {exist:false};
 *  потолочная зона — {exist:false, polygon} с ЕЁ СОБСТВЕННЫМ полигоном
 *  (PlasterCeiling.delete бандла, ревью 452 №5). Слот, не содержащий своих ID,
 *  не трогается. Если в журнале есть ИСХОДНАЯ запись затронутого слота
 *  (original из captureOwn, ревью 456 №1), откат восстанавливает её целиком —
 *  прежние части ребра возвращаются, а не только удаляются новые. Возвращает
 *  число контейнеров с правками. */
export function restoreOwnByIds(model: Model, rid: string, own: readonly OwnRecord[]): number {
  const room = ((model.rooms2 ?? {}) as Record<string, Record<string, unknown>>)[rid];
  if (!room) return 0;
  let touched = 0;
  for (const rec of own) {
    const arr = Array.isArray(room[rec.key]) ? [...(room[rec.key] as Array<Record<string, unknown>>)] : [];
    let changed = false;
    if (rec.ids.length > 0 && rec.original !== undefined) {
      // откат по исходной записи (ревью 456 №1): слот со своими ID (или записанный
      // индекс — информационный fallback) восстанавливается дословно
      let target = -1;
      for (let i = 0; i < arr.length; i++) {
        const slot = arr[i] as Record<string, unknown> | undefined;
        if (!slot || slot["exist"] !== true) continue;
        if (CEILING_KEYS.includes(rec.key)) {
          const zoneId = typeof slot["id"] === "string" ? slot["id"] : undefined;
          if (zoneId !== undefined && rec.ids.includes(zoneId)) { target = i; break; }
          continue;
        }
        const parts = (slot["parts"] ?? {}) as Record<string, unknown>;
        if (rec.ids.every((id) => !id.startsWith("name:") && id in parts)) { target = i; break; }
      }
      if (target === -1 && Number.isInteger(rec.index) && rec.index >= 0 && rec.index < arr.length) target = rec.index;
      if (target >= 0 && JSON.stringify(arr[target]) !== JSON.stringify(rec.original)) {
        arr[target] = structuredClone(rec.original);
        changed = true;
      }
      if (changed) {
        room[rec.key] = arr;
        touched++;
      }
      continue;
    }
    for (let i = 0; i < arr.length; i++) {
      const slot = arr[i] as Record<string, unknown> | undefined;
      if (!slot || slot["exist"] !== true) continue;
      if (CEILING_KEYS.includes(rec.key)) {
        const zoneId = typeof slot["id"] === "string" ? slot["id"] : undefined;
        if (!zoneId || !rec.ids.includes(zoneId)) continue;
        const poly = Array.isArray(slot["polygon"]) ? slot["polygon"] : undefined;
        arr[i] = { exist: false, ...(poly ? { polygon: poly } : {}) };
        changed = true;
        continue;
      }
      const parts = { ...((slot["parts"] ?? {}) as Record<string, Record<string, unknown>>) };
      const out: Record<string, unknown> = { ...slot };
      let removed = 0;
      for (const id of rec.ids) {
        if (id.startsWith("name:")) {
          if (typeof out["name"] === "string" && `name:${out["name"]}` === id) { delete out["name"]; removed++; }
          continue;
        }
        if (id in parts) { delete parts[id]; removed++; }
      }
      if (removed === 0) continue;
      const hasName = typeof out["name"] === "string" && out["name"] !== "";
      arr[i] = Object.keys(parts).length > 0 || hasName ? { ...out, parts } : { exist: false };
      changed = true;
    }
    if (changed) {
      room[rec.key] = arr;
      touched++;
    }
  }
  return touched;
}

/** Живы ли на сервере СВОИ записи по журналу (стены: все ID в parts слота,
 *  маркер name: — в поле name; потолок: живая зона с нужным id). */
export function ownRecordsAlive(model: Model, rid: string, own: readonly OwnRecord[]): boolean {
  const room = ((model.rooms2 ?? {}) as Record<string, Record<string, unknown>>)[rid];
  if (!room) return own.length === 0;
  const alive = (key: LiningKey): Map<number, string[]> => aliveIdsOf(model, rid, key);
  const caches = new Map<LiningKey, Map<number, string[]>>();
  for (const rec of own) {
    if (!caches.has(rec.key)) caches.set(rec.key, alive(rec.key));
    const slots = caches.get(rec.key)!;
    const found = [...slots.values()].some((ids) => rec.ids.every((id) => ids.includes(id)));
    if (!found) return false;
  }
  return true;
}
