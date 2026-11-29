// 450 — проба штукатурки/изоляции: гард ПУСТОЙ КОМНАТЫ, снимок слотов комнаты
// и восстановление ПО СНИМКУ (решение координатора 459 — упростить пробы вместо
// учёта ID записей; закрывает блокеры и major ревью 456 «Восстановление при
// частичной записи»: никакой идентификации записей по name/индексам слотов —
// до любой записи комната обязана быть пустой, поэтому восстановление возвращает
// слоты ЭТОЙ комнаты целиком, и чужого данные тронуть невозможно по построению).
// Ревью 462: C — снимок фиксирует наличие каждого ключа, созданный пробой ключ
// без исходника удаляется; D — решение о restore-save по СЕРВЕРНОЙ модели
// (restoreTouchedOnServer), а не по локальной копии; E — скаты *_slopes не
// снимаются и не восстанавливаются (производные, под входным/итоговым гардом).
// Живые ID (aliveIdsOf/aliveIdSet) остаются для проверок «записи живы на сервере»
// и follow-up 456 «отсутствие КАЖДОГО ID после remove». Модуль без сети.
import type { Model } from "../../src/model/types.ts";

export type LiningKey = "plasters" | "isolations" | "plasters_ceilings" | "isolations_ceilings";

/** Контейнеры записей комнаты (массивы; пустая запись — {exist:false},
 *  живая — {exist:true, parts|id...}, короткая — {exist:true, name}). */
export const LINING_KEYS: readonly LiningKey[] = [
  "plasters", "isolations", "plasters_ceilings", "isolations_ceilings",
] as const;

/** Словари скатов проёмов (ключ — скат, значение {exist:false} — заглушки
 *  редактора; инструментом этапа 450 не пишутся). */
export type SlopeKey = "plasters_slopes" | "isolations_slopes";
export const SLOPE_KEYS: readonly SlopeKey[] = ["plasters_slopes", "isolations_slopes"] as const;

const roomOf = (model: Model, rid: string): Record<string, unknown> | null =>
  ((model.rooms2 ?? {}) as Record<string, Record<string, unknown>>)[rid] ?? null;

/** Гард пустой КОМНАТЫ (459 п.2): до любой записи во всей комнате не должно быть
 *  живых и коротких записей — exist:true в каждом из LINING_KEYS (включая
 *  короткую форму {exist:true, name} и потолочную зону exist:true БЕЗ id, которую
 *  прежняя проверка пустоты не видела) и exist:true в словарях скатов *_slopes.
 *  Возвращает список проблем; пустой список — комната пуста, писать можно. */
export function roomLiningProblems(model: Model, rid: string): string[] {
  const room = roomOf(model, rid);
  if (!room) return [];
  const out: string[] = [];
  for (const key of LINING_KEYS) {
    const arr = Array.isArray(room[key]) ? room[key] as Array<Record<string, unknown>> : [];
    for (let i = 0; i < arr.length; i++) {
      const rec = arr[i] as Record<string, unknown> | undefined;
      if (!rec || rec["exist"] !== true) continue;
      const marker = typeof rec["name"] === "string" && rec["name"] !== ""
        ? `короткая запись name:${String(rec["name"])}`
        : typeof rec["id"] === "string" && rec["id"] !== ""
          ? `зона ${String(rec["id"])}`
          : Object.keys((rec["parts"] ?? {}) as Record<string, unknown>).length > 0
            ? `${Object.keys((rec["parts"] ?? {}) as Record<string, unknown>).length} частей`
            : "запись exist:true без id (невидима прежней проверке пустоты)";
      out.push(`${key}[${i}]: ${marker}`);
    }
  }
  for (const key of SLOPE_KEYS) {
    const dict = room[key];
    if (dict === null || typeof dict !== "object" || Array.isArray(dict)) continue;
    for (const [sk, v] of Object.entries(dict as Record<string, unknown>)) {
      if (v && (v as Record<string, unknown>)["exist"] === true) out.push(`${key}[${sk}]: живая запись ската`);
    }
  }
  return out;
}

/** Живые ID слотов контейнера комнаты: у стен — ключи parts; у потолка — id живой
 *  зоны; у короткой записи {exist:true, name} — маркер «name:<kind>». */
export function aliveIdsOf(model: Model, rid: string, key: LiningKey): Map<number, string[]> {
  const out = new Map<number, string[]>();
  const room = roomOf(model, rid);
  if (!room) return out;
  const arr = Array.isArray(room[key]) ? room[key] as Array<Record<string, unknown>> : [];
  for (let i = 0; i < arr.length; i++) {
    const rec = arr[i] as Record<string, unknown> | undefined;
    if (!rec || rec["exist"] !== true) continue;
    if (key.endsWith("_ceilings")) {
      if (typeof rec["id"] === "string" && rec["id"] !== "") out.set(i, [rec["id"]]);
      continue;
    }
    const ids = Object.keys((rec["parts"] ?? {}) as Record<string, unknown>);
    if (ids.length > 0) out.set(i, ids);
    else if (typeof rec["name"] === "string" && rec["name"] !== "") out.set(i, [`name:${rec["name"]}`]);
  }
  return out;
}

/** Множество ВСЕХ живых ID записи комнаты по всем контейнерам (для follow-up
 *  456: проверка отсутствия КАЖДОГО своего ID после remove, а не отрицание
 *  «все живы»). */
export function aliveIdSet(model: Model, rid: string): Set<string> {
  const out = new Set<string>();
  for (const key of LINING_KEYS) {
    for (const ids of aliveIdsOf(model, rid, key).values()) for (const id of ids) out.add(id);
  }
  return out;
}

/** Снимок слотов комнаты (459 п.2, уточнён ревью 462 C/E): контейнеры
 *  LINING_KEYS — те, что проба действительно меняет. Скаты *_slopes НЕ входят:
 *  они производные (заглушки {exist:false} пересоздаёт редактор с новыми
 *  ключами) — восстановление ската записывало бы старый ключ после
 *  перегенерации и давало touched>0 с холостым save (ревью 462 E); живые скаты
 *  остаются под входным (roomLiningProblems) и итоговым гардом.
 *  C (ревью 462): снимок фиксирует НАЛИЧИЕ каждого ключа — values хранит
 *  существовавшие значения (включая null), absent — ключи, которых не было;
 *  при восстановлении созданный пробой ключ удаляется. */
export interface RoomLiningSnapshot {
  /** Существовавшие контейнеры — глубокие копии (или null, если был null). */
  values: Partial<Record<LiningKey, unknown>>;
  /** Ключи, ОТСУТСТВОВАВШИЕ на комнате до пробы, — созданное пробой удаляется. */
  absent: LiningKey[];
}

export function snapshotRoomLinings(model: Model, rid: string): RoomLiningSnapshot {
  const room = roomOf(model, rid);
  const snap: RoomLiningSnapshot = { values: {}, absent: [] };
  if (!room) return snap;
  for (const key of LINING_KEYS) {
    // C: наличие ключа фиксируется по свойству комнаты — null восстанавливается
    // значением null, отсутствие (нет свойства) — удалением созданного пробой
    if (Object.prototype.hasOwnProperty.call(room, key)) snap.values[key] = structuredClone(room[key]);
    else snap.absent.push(key);
  }
  return snap;
}

/** Есть ли в снимке хотя бы один контейнер. */
export function snapshotPresent(snap: RoomLiningSnapshot): boolean {
  return Object.keys(snap.values).length > 0 || snap.absent.length > 0;
}

/** Восстановление ПО СНИМКУ (459 п.2): вернуть слоты ЭТОЙ комнаты целиком.
 *  Комната перед пробой была пуста (гард roomLiningProblems), поэтому полная
 *  замена контейнеров снимком не трогает чужие данные — их в комнате нет.
 *  C (ревью 462): ключ, которого не было (absent), но который создала проба,
 *  УДАЛЯЕТСЯ, а не оставляется. Скаты *_slopes не восстанавливаются (E).
 *  Возвращает число контейнеров с ФАКТИЧЕСКОЙ правкой (сравнение JSON до/после;
 *  повторное восстановление холостое). */
export function restoreRoomSnapshot(model: Model, rid: string, snap: RoomLiningSnapshot): number {
  const room = roomOf(model, rid);
  if (!room) return 0;
  let touched = 0;
  for (const key of LINING_KEYS) {
    if (key in snap.values) {
      const want = structuredClone(snap.values[key]);
      if (JSON.stringify(room[key]) !== JSON.stringify(want)) {
        room[key] = want;
        touched++;
      }
    } else if (snap.absent.includes(key)) {
      if (room[key] !== undefined) {
        delete room[key];
        touched++;
      }
    }
  }
  return touched;
}

/** Решение о восстановительной записи по СЕРВЕРНОЙ модели (ревью 462 D):
 *  число контейнеров комнаты, расходящихся со снимком, — остаток пробы на
 *  сервере. Решение о restore-save принимается по НЕЗАВИСИМО перечитанной
 *  серверной модели, а не по локальной копии: штатный restore мог уже вернуть
 *  локальные слоты (touched=0), а его save — упасть до записи, и сервер остался
 *  бы с результатами apply. 0 — сервер соответствует снимку, запись не нужна. */
export function restoreTouchedOnServer(model: Model, rid: string, snap: RoomLiningSnapshot): number {
  const room = roomOf(model, rid);
  if (!room) return 0;
  let diff = 0;
  for (const key of LINING_KEYS) {
    if (key in snap.values) {
      if (JSON.stringify(room[key]) !== JSON.stringify(snap.values[key])) diff++;
    } else if (snap.absent.includes(key) && room[key] !== undefined) {
      diff++;
    }
  }
  return diff;
}
