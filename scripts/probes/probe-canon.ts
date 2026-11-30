// Строгий канон-дифф живых проб 488 (фикс ревью 487 №10): допуски производных
// ограничены и путём, и переходом.
//
// 1) projection предметов воды: допускается ТОЛЬКО переход «поля не было →
//    появилась корректная точка» у предмета воды (add_waters_to_graph бандла 769
//    вычисляет и записывает props.projection, если поля нет:
//    «if(!n.props.projection){…n.props.projection=l}»). Удаление или замена
//    существующей проекции — «other» (требует отдельного обоснования).
// 2) скатные заглушки *_slopes {exist:false}: допускаются только ВНУТРИ
//    контейнеров *_slopes (сегмент пути, оканчивающийся на _slopes) и только как
//    появление/исчезновение заглушки (одна сторона — заглушка, вторая —
//    отсутствующее поле). Замена пользовательской записи заглушкой, замена
//    заглушки пользовательской записью и заглушки вне *_slopes — «other».
// Модуль без сети; используется пробами 488 и юнит-тестами.

export type CanonDiffStrict = {
  /** Заглушки *_slopes (появление/исчезновение) — допуск ≤ 16. */
  slopes: number;
  /** Появление projection у предметов воды — допуск без лимита. */
  projections: number;
  /** Всё остальное — расхождения, запрет (пути, ≤ 20). */
  other: string[];
  all: number;
};

type AnyRec = Record<string, unknown>;

/** Заглушка {exist:false} и ничего больше. */
export function isSlopeStub(v: unknown): boolean {
  return v !== null && typeof v === "object" && !Array.isArray(v) && (v as AnyRec)["exist"] === false && Object.keys(v as AnyRec).length === 1;
}

/** Корректная точка проекции: объект с числовыми x/y. */
export function isPointLike(v: unknown): boolean {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const r = v as AnyRec;
  return typeof r["x"] === "number" && typeof r["y"] === "number";
}

const WATER_ITEM_NAMES = new Set(["water", "water_column_hot", "water_column_cold", "drainage_column", "ceiling_water"]);

function isWaterItemName(v: unknown): boolean {
  const name = String((v as AnyRec | null | undefined)?.["name"] ?? "");
  return WATER_ITEM_NAMES.has(name) || name.startsWith("waterspot_");
}

export function canonDiffStrict(a: unknown, b: unknown): CanonDiffStrict {
  const found: { path: string; kind: "slope" | "projection" | "other" }[] = [];
  // имя текущего предмета (для допуска projection только у предметов воды)
  let currentItem: unknown = null;
  const walk = (x: unknown, y: unknown, path: string, depth: number): void => {
    if (JSON.stringify(x) === JSON.stringify(y)) return;
    const seg = path.split(".").pop() ?? "";
    const inSlopes = /_slopes(\[\d+\])?$/.test(seg) || /\._slopes\./.test(path);
    // скатная заглушка: только контейнер *_slopes и только появление/исчезновение
    if (isSlopeStub(x) || isSlopeStub(y)) {
      const xAbsent = x === undefined;
      const yAbsent = y === undefined;
      const transition = (isSlopeStub(x) && yAbsent) || (isSlopeStub(y) && xAbsent);
      if (inSlopes && transition) { found.push({ path, kind: "slope" }); return; }
      found.push({ path, kind: "other" });
      return;
    }
    if (/^\$\.items\.[^.]+$/.test(path)) currentItem = x ?? y;
    // projection предметов воды: только «не было → появилась точка»
    if (/^\$\.items\.[^.]+\.projection$/.test(path)) {
      if (isWaterItemName(currentItem) && x === undefined && isPointLike(y)) {
        found.push({ path, kind: "projection" });
        return;
      }
      found.push({ path, kind: "other" });
      return;
    }
    if (depth >= 6 || Array.isArray(x) !== Array.isArray(y) || x === null || y === null || typeof x !== "object" || typeof y !== "object") {
      found.push({ path, kind: "other" });
      return;
    }
    if (Array.isArray(x) && Array.isArray(y)) {
      if (x.length !== y.length) {
        // появление/исчезновение элементов массива: сравним поэлементно общую часть
        const n = Math.min(x.length, y.length);
        for (let i = 0; i < n; i++) walk(x[i], y[i], `${path}[${i}]`, depth + 1);
        // хвост — только заглушки в *_slopes
        const tail = (x.length > y.length ? x.slice(n) : y.slice(n)) as unknown[];
        if (inSlopes && tail.every((t) => isSlopeStub(t))) {
          found.push({ path, kind: "slope" });
          return;
        }
        found.push({ path, kind: "other" });
        return;
      }
      for (let i = 0; i < x.length; i++) walk(x[i], y[i], `${path}[${i}]`, depth + 1);
      return;
    }
    for (const k of [...new Set([...Object.keys(x as AnyRec), ...Object.keys(y as AnyRec)])].sort()) {
      walk((x as AnyRec)[k], (y as AnyRec)[k], `${path}.${k}`, depth + 1);
    }
  };
  walk(a, b, "$", 0);
  return {
    slopes: found.filter((o) => o.kind === "slope").length,
    projections: found.filter((o) => o.kind === "projection").length,
    other: found.filter((o) => o.kind === "other").map((o) => o.path).slice(0, 20),
    all: found.length,
  };
}
