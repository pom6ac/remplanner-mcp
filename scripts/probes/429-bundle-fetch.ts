// 429 (шаг 0, АНОНИМНЫЙ проект — аккаунт не используется): свежесть офлайн-копий
// бандлов редактора. Читает window.global_version страницы, скачивает по паттерну
// 260-zone-src.ts (performance.getEntriesByType("resource"), фильтр
// app\..*\.min\.js|planner\.tools.*\.js) свежие бандлы в НОВУЮ копию
// КОРНЕВОГО .orca-reports/tmp/429-app.js / 429-planner-tools.js (существующие
// файлы НЕ перезаписываются, офлайн-копия 268-app.js не трогается). Записей нет.
//   node scripts/probes/429-bundle-fetch.ts
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { launch, newAnonProject } from "./phase2-lib.ts";
import { gitRepoRoot } from "../../src/repo-root.ts";

const root = gitRepoRoot();
if (!root) { console.error("корень репо не найден — некуда писать копии"); process.exit(1); }
const OUT_DIR = join(root, ".orca-reports", "tmp");
mkdirSync(OUT_DIR, { recursive: true });
const APP_OUT = join(OUT_DIR, "429-app.js");
const TOOLS_OUT = join(OUT_DIR, "429-planner-tools.js");

const browser = await launch();
try {
  const page = await newAnonProject(browser);
  const gv = await page.evaluate(() => (window as any).global_version);
  console.log("global_version страницы:", gv);
  for (const [out, re, label] of [
    [APP_OUT, /app\..*\.min\.js/, "app"],
    [TOOLS_OUT, /planner\.tools.*\.js/, "planner.tools"],
  ] as const) {
    if (existsSync(out)) { console.log(`${label}: копия уже есть, НЕ перезаписывается: ${out}`); continue; }
    const urls = await page.evaluate(() =>
      (performance.getEntriesByType("resource") as any[]).map((r: any) => r.name));
    const hit = urls.find((u) => re.test(u));
    if (!hit) { console.error(`${label}: бандл не найден среди ресурсов (${urls.length} всего) — СТОП`); process.exitCode = 1; continue; }
    const body = await page.evaluate(async (u) => await (await fetch(u)).text(), hit);
    writeFileSync(out, body);
    console.log(`${label}: ${hit.split("/").pop()} → ${out} (${body.length} байт), global_version=${gv}`);
  }
} finally {
  await browser.close().catch(() => {});
}
process.exit(process.exitCode ?? 0);
