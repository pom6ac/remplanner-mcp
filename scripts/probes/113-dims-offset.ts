// 113: разведка шаг 8 — cm-ruler меню (offset/side), updateComment предмета, лимиты ширины размера.
// 473 (ревью №1, blocker): наружу (stdout И файл) идут ТОЛЬКО агрегаты —
// счётчики совпадений паттернов в бандлах и типизированное описание узла
// #cm-ruler. Никаких вырезок исходников бандла и outerHTML в обоих каналах:
// агрегаты строятся до возврата из evaluate.
// 477 (финальный фикс): имя тега сверяется с ПЕРЕЧНЁМ ожидаемых тегов, а не с
// синтаксисом (rev. 477 major №3) — произвольное имя узла наружу не идёт,
// всё незнакомое — фиксированное «other». Каждый уникальный JS-ресурс
// читается ОДИН раз для всех паттернов, число запросов ограничено проектным
// пределом 30 запросов в минуту (rev. 477 major №8). Логика чтения и подсчёта
// — чистые экспортируемые функции (офлайн-тесты на синтетике).
import { launch, newAnonProject, buildBase, writeOut } from "./phase2-lib.ts";
import { pathToFileURL } from "node:url";

/** Ожидаемые имена тегов узла #cm-ruler (разметка контекстного меню редактора). */
export const EXPECTED_TAGS = new Set(["div", "ul", "li", "nav", "menu", "section"]);

/** Агрегат узла #cm-ruler: только признак, имя тега из перечня и счётчики. */
export type CmRulerSummary = {
  found: boolean;
  /** Имя тега из EXPECTED_TAGS (нижний регистр); всё прочее — «other». */
  tag: string | null;
  attr_count: number;
  /** В узле есть элемент с offset в классе. */
  has_offset: boolean;
};

/**
 * Белый список для узла DOM (ревью 477 major №3): наружу идёт только имя тега
 * из фиксированного ПЕРЕЧНЯ ожидаемых тегов («other» — всё прочее) и счётчики;
 * секрет в outerHTML/атрибутах/произвольном имени тега не проходит.
 */
export function summarizeCmRuler(raw: { found: boolean; tag: string | null; attr_count: number; has_offset: boolean }): CmRulerSummary {
  const rawTag = raw.tag === null ? null : String(raw.tag).toLowerCase();
  const tag = rawTag !== null && EXPECTED_TAGS.has(rawTag) ? rawTag : "other";
  return { found: raw.found === true, tag, attr_count: Number(raw.attr_count) || 0, has_offset: raw.has_offset === true };
}

/** Счётчики совпадений паттернов в бандлах: только имена паттернов и числа. */
export function summarizeBundleHits(raw: Array<{ pat: string; count: number }>): Array<{ pat: string; count: number }> {
  return raw.map((h) => ({ pat: String(h.pat), count: Number(h.count) || 0 }));
}

/**
 * Уникальные JS-ресурсы страницы (ревью 477 major №8): дубликаты убираются,
 * число чтений ограничено MAX_BUNDLE_FETCHES — суммарно с загрузкой страницы
 * проба держится в пределах 30 запросов в минуту.
 */
export const MAX_BUNDLE_FETCHES = 20;

export function uniqueJsResources(urls: string[]): string[] {
  const out: string[] = [];
  for (const u of urls) {
    if (typeof u !== "string" || !/\.js(\?|$)/.test(u)) continue;
    if (!out.includes(u)) out.push(u);
    if (out.length >= MAX_BUNDLE_FETCHES) break;
  }
  return out;
}

/** Паттерны поиска в бандлах (агрегат наружу — только имя паттерна и число). */
export const BUNDLE_PATTERNS: RegExp[] = [
  /offset\.side/g,
  /offset\.val/g,
  /updateComment\(\)\{[\s\S]{0,600}/,
  /cm-ruler--width/g,
  /ruler_offset/g,
];

/**
 * Подсчитать все паттерны по УЖЕ прочитанным текстам (ревью 477 major №8):
 * чтение ресурса не зависит от числа паттернов — каждый текст используется
 * для всех паттернов.
 */
export function countHitsPerPattern(texts: string[], patterns: RegExp[] = BUNDLE_PATTERNS): Array<{ pat: string; count: number }> {
  return patterns.map((pat) => {
    let count = 0;
    for (const txt of texts) {
      const re = new RegExp(pat.source, "g");
      while (re.exec(txt) !== null) count++;
    }
    return { pat: pat.source, count };
  });
}

async function main(): Promise<void> {
  const browser = await launch();
  const page = await newAnonProject(browser);
  await buildBase(page);

  // --- бандлы: список уникальных ресурсов из страницы, каждый читается ОДИН раз ---
  const urls: string[] = await page.evaluate(() =>
    (performance.getEntriesByType("resource") as Array<{ name: string }>).map((r) => r.name),
  );
  const unique = uniqueJsResources(urls);
  const texts: string[] = [];
  for (const url of unique) {
    const txt: string | null = await page.evaluate(async (u) => {
      try {
        return await fetch(u).then((r) => r.text());
      } catch {
        return null; // недоступный бандл — пропустить
      }
    }, url);
    if (txt !== null) texts.push(txt);
  }
  const hitSummary = summarizeBundleHits(countHitsPerPattern(texts));
  for (const h of hitSummary) console.log(`bundle pat ${h.pat}: hits=${h.count}`);
  writeOut("113-bundle-offset", { hits: hitSummary, resources_requested: unique.length });

// --- DOM контекстного меню размера: агрегат узла, никакой outerHTML ---
const cm = await page.evaluate(() => {
  const el: Element | null = document.querySelector("#cm-ruler");
  if (!el) return { found: false, tag: null, attr_count: 0, has_offset: false };
  return {
    found: true,
    tag: typeof el.tagName === "string" ? el.tagName : null,
    attr_count: el.attributes ? el.attributes.length : 0,
    has_offset: el.querySelector("[class*='offset']") !== null,
  };
});
const summary = summarizeCmRuler(cm);
console.log(`cm-ruler: found=${summary.found} tag=${summary.tag} attrs=${summary.attr_count} has_offset=${summary.has_offset}`);
writeOut("113-cm-ruler-summary", summary);
await browser.close();
process.exit(0);
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) await main();
