// 113: разведка шаг 8 — cm-ruler меню (offset/side), updateComment предмета, лимиты ширины размера.
// 473 (ревью №1, blocker): наружу (stdout И файл) идут ТОЛЬКО агрегаты —
// счётчики совпадений паттернов в бандлах и типизированное описание узла
// #cm-ruler (признак, имя тега из белого списка, счётчик атрибутов, признак
// offset). Никаких вырезок исходников бандла и outerHTML в обоих каналах:
// агрегаты строятся до возврата из evaluate.
import { launch, newAnonProject, buildBase, writeOut } from "./phase2-lib.ts";
import { pathToFileURL } from "node:url";

/** Агрегат узла #cm-ruler: только признак, имя тега и счётчики. */
export type CmRulerSummary = {
  found: boolean;
  /** Имя тега из белого списка (/^[a-z][a-z0-9-]*$/i); всё прочее — маска. */
  tag: string | null;
  attr_count: number;
  /** В узле есть элемент с offset в классе. */
  has_offset: boolean;
};

/**
 * Белый список для узла DOM (ревью 473 №1): наружу идёт только имя тега из
 * фиксированного формата и счётчики; секрет в outerHTML/атрибутах не проходит.
 */
export function summarizeCmRuler(raw: { found: boolean; tag: string | null; attr_count: number; has_offset: boolean }): CmRulerSummary {
  const tag = raw.tag === null
    ? null
    : /^[a-z][a-z0-9-]*$/i.test(raw.tag)
      ? raw.tag.toLowerCase()
      : "<неимя-тега>";
  return { found: raw.found === true, tag, attr_count: Number(raw.attr_count) || 0, has_offset: raw.has_offset === true };
}

/** Счётчики совпадений паттернов в бандлах: только имена паттернов и числа. */
export function summarizeBundleHits(raw: Array<{ pat: string; count: number }>): Array<{ pat: string; count: number }> {
  return raw.map((h) => ({ pat: String(h.pat), count: Number(h.count) || 0 }));
}

async function main(): Promise<void> {
  const browser = await launch();
  const page = await newAnonProject(browser);
  await buildBase(page);

  // --- бандлы: только счётчики совпадений паттернов (без фрагментов исходников) ---
  const found = await page.evaluate(async () => {
  const urls = (performance.getEntriesByType("resource") as any[]).map((r) => r.name).filter((u: string) => /\.js(\?|$)/.test(u));
  const pats: RegExp[] = [/offset\.side/g, /offset\.val/g, /updateComment\(\)\{[\s\S]{0,600}/, /cm-ruler--width/g, /ruler_offset/g];
  const hits: Array<{ pat: string; count: number }> = [];
  for (const pat of pats) {
    let count = 0;
    for (const url of urls) {
      try {
        const txt = await fetch(url).then((r) => r.text());
        const re = new RegExp(pat.source, "g");
        while (re.exec(txt) !== null) count++;
      } catch { /* недоступный бандл — пропустить */ }
    }
    hits.push({ pat: pat.source, count });
  }
  return { hits };
});
const hitSummary = summarizeBundleHits(found.hits);
for (const h of hitSummary) console.log(`bundle pat ${h.pat}: hits=${h.count}`);
writeOut("113-bundle-offset", hitSummary);

// --- DOM контекстного меню размера: агрегат узла, никакой outerHTML ---
const cm = await page.evaluate(() => {
  const el: any = document.querySelector("#cm-ruler");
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
