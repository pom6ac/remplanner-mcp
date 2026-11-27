// 429 (разведка, АНОНИМНЫЙ проект — аккаунт не используется, AGENTS.md пр.4):
// структура листов «Штукатурка» (shtukaturka) и «Изоляция» (isolation) + потолочная
// изоляция: какие plannertool_* есть в DOM, какие помечены is_pro, какие ключи
// свободны по PRO_EDITOR_KEYS; как клик инструмента по комнате создаёт записи
// rooms2[].plasters/isolations (дифф project.copy("server")), и как их снять
// инструментами remove_plaster/remove_isolation (тоже free, бандл: tool→"eraser").
// ЗАПИСЕЙ НА СЕРВЕР НЕТ: проект анонимный, save не вызывается; откат — reload
// страницы (рабочая модель не сохраняется). Вывод: .orca-reports/tmp/429-recon-anon.json.
//   node scripts/probes/429-anon-recon.ts [--headed] [--keep]
import {
  launch, newAnonProject, buildBase, copyServer, switchSheet, pickTool, escape,
  clickAt, diffModels, clearFog, shot,
} from "./phase2-lib.ts";
import type { Page } from "playwright-core";
import { writeFileSync, mkdirSync } from "node:fs";
import { PRO_EDITOR_KEYS } from "../../src/server/pro-editor-keys.generated.ts";

const OUT = ".orca-reports/tmp/429-recon-anon.json";
const headed = process.argv.includes("--headed");
const keep = process.argv.includes("--keep");

type ToolInfo = {
  key: string;
  title: string;
  is_pro_class: boolean;
  group_is_pro: boolean;
  in_pro_keys: boolean;
  visible: boolean;
  subtools_of: string | null;
};

/** Раскрыть все свёрнутые группы субинструментов (data-target). */
async function expandGroups(page: Page): Promise<number> {
  return page.evaluate(() => {
    const openers = Array.from(document.querySelectorAll("[data-target]")) as HTMLElement[];
    let n = 0;
    for (const o of openers) {
      try { o.click(); n++; } catch { /* */ }
    }
    return n;
  });
}

/** Все plannertool_* в DOM с классами/заголовками (разметка редактора). */
async function dumpTools(page: Page): Promise<ToolInfo[]> {
  return page.evaluate(() => {
    const out: ToolInfo[] = [];
    const els = Array.from(document.querySelectorAll('[id^="plannertool_"]')) as HTMLElement[];
    for (const el of els) {
      const key = el.id.replace(/^plannertool_/, "");
      const group = el.closest(".tools_item, .subtools_item") as HTMLElement | null;
      const sub = el.closest(".subtools") as HTMLElement | null;
      out.push({
        key,
        title: (el.getAttribute("title") ?? el.textContent ?? "").trim().slice(0, 80),
        is_pro_class: el.classList.contains("is_pro"),
        group_is_pro: !!(group && group.classList.contains("is_pro")),
        in_pro_keys: false,
        visible: !!el.offsetParent,
        subtools_of: sub && sub.id ? sub.id : null,
      });
    }
    return out;
  }) as Promise<ToolInfo[]>;
}

/** Состояние коллекций отделки всех комнат (компактно). */
async function decorState(page: Page) {
  return page.evaluate(() => {
    const m: any = (window as any).project.copy("server");
    const FIELDS = ["plasters", "isolations", "plasters_ceilings", "plasters_slopes", "isolations_slopes",
      "decors", "decors_slopes", "hydroisolations", "hydroisolations_walls", "warms_walls", "floors", "ceilings", "caps"];
    const rooms: Record<string, unknown> = {};
    for (const [rid, r] of Object.entries<any>(m.rooms2 ?? {})) {
      const rec: Record<string, unknown> = {};
      for (const f of FIELDS) {
        const v = (r as any)[f];
        if (v === undefined || v === null) continue;
        const s = JSON.stringify(v);
        if (s === undefined) continue;
        // сжатие: exist:false-заглушки без parts не интересны
        if (Array.isArray(v)) {
          const live = v.filter((e: any) => e && (e.exist || (e.parts && Object.keys(e.parts).length)));
          if (live.length) rec[f] = live;
        } else if (typeof v === "object" && Object.keys(v).length) {
          const live: Record<string, unknown> = {};
          for (const [k, e] of Object.entries<any>(v)) if (e && (e.exist || (e.parts && Object.keys(e.parts).length))) live[k] = e;
          if (Object.keys(live).length) rec[f] = live;
        }
      }
      if (Object.keys(rec).length) rooms[rid] = rec;
    }
    return { rooms, tool: (window as any).tool, tool_group: (window as any).tool_group, plan: (window as any).plan };
  });
}

async function main() {
  const browser = await launch();
  const summary: Record<string, unknown> = { date: new Date().toISOString() };
  try {
    const page = await newAnonProject(browser);
    summary.global_version = await page.evaluate(() => (window as any).global_version);
    const baseIds = await buildBase(page);
    summary.base_ids = baseIds;

    // 1. Разметка листов
    const sheets: Record<string, ToolInfo[]> = {};
    for (const sheet of ["shtukaturka", "isolation", "ceiling"]) {
      await switchSheet(page, sheet);
      await expandGroups(page);
      const tools = await dumpTools(page);
      for (const t of tools) t.in_pro_keys = (PRO_EDITOR_KEYS as readonly string[]).includes(t.key);
      sheets[sheet] = tools;
      const rel = tools.filter((t) => /plaster|isolation|cotton|shtuk/i.test(t.key) || /штукатур|изоляц/i.test(t.title));
      summary[`sheet_${sheet}`] = {
        total: tools.length,
        visible_total: tools.filter((t) => t.visible).length,
        related: rel.map((t) => `${t.key} | ${t.title} | ${t.is_pro_class || t.group_is_pro || t.in_pro_keys ? "PRO" : "free"} | visible=${t.visible}`),
        visible_free_related: rel.filter((t) => t.visible && !t.is_pro_class && !t.group_is_pro && !t.in_pro_keys).map((t) => t.key),
      };
      console.log(`\n=== лист ${sheet}:`, JSON.stringify(summary[`sheet_${sheet}`], null, 1));
    }
    summary.raw_tools = sheets;
    await page.screenshot({ path: ".orca-reports/tmp/429-recon-shtukaturka.png" }).catch(() => {});

    // 2. Клик-пробы свободных инструментов на комнате A (центр — «на всю комнату»)
    const A_CENTER = { x: 150, y: -150 };
    const A_TOP_FACE = { x: 150, y: -287 }; // внутренняя грань верхней стены
    const attempts: Record<string, unknown> = {};
    const tryApply = async (sheet: string, key: string, at: { x: number; y: number }, tag: string) => {
      await switchSheet(page, sheet);
      const pick = await pickTool(page, key);
      const before = await decorState(page);
      if (pick === "ok") await clickAt(page, at);
      await escape(page);
      const after = await decorState(page);
      const diff = pick === "ok" ? diffModels(before.rooms, after.rooms) : {};
      attempts[tag] = {
        pick, tool_after: after.tool, tool_group_after: after.tool_group, plan: after.plan,
        changed: Object.keys(diff), diff,
      };
      console.log(`--- ${tag}: pick=${pick} tool=${after.tool} group=${after.tool_group} changed=${JSON.stringify(Object.keys(diff))}`);
      console.log(JSON.stringify(diff, null, 1).slice(0, 4000));
      return { pick, before, after, diff };
    };
    const tryRemove = async (sheet: string, removeKey: string, tag: string) => {
      await switchSheet(page, sheet);
      const pick = await pickTool(page, removeKey);
      const before = await decorState(page);
      if (pick === "ok") await clickAt(page, A_CENTER);
      await escape(page);
      const after = await decorState(page);
      const diff = pick === "ok" ? diffModels(before.rooms, after.rooms) : {};
      attempts[tag] = { pick, changed: Object.keys(diff), diff };
      console.log(`--- ${tag}: pick=${pick} changed=${JSON.stringify(Object.keys(diff))}`);
      console.log(JSON.stringify(diff, null, 1).slice(0, 3000));
    };

    // plaster: свободные apply-инструменты, ВИДИМЫЕ на листе shtukaturka, по теме plaster
    const freeOf = (sheet: string, re: RegExp): ToolInfo[] =>
      (sheets[sheet] ?? []).filter((t) => t.visible && !t.is_pro_class && !t.group_is_pro && !t.in_pro_keys && re.test(t.key));
    const plasterFree = freeOf("shtukaturka", /plaster/).filter((t) => !t.key.startsWith("remove_"));
    if (plasterFree.length) {
      const key = plasterFree[0]!.key;
      await tryApply("shtukaturka", key, A_CENTER, `plaster:${key}:center`);
      await tryRemove("shtukaturka", "remove_plaster", "plaster:remove_plaster:center");
      // повторное применение после снятия — клик у стены («на отдельную стену»)
      await tryApply("shtukaturka", key, A_TOP_FACE, `plaster:${key}:wall-face`);
      await tryRemove("shtukaturka", "remove_plaster", "plaster:remove_plaster:wall-face");
    } else {
      attempts["plaster"] = "нет свободных видимых apply-инструментов темы plaster на листе shtukaturka";
      console.log("--- plaster: свободных видимых apply-инструментов нет");
    }

    // isolation: свободные apply-инструменты листа isolation (материалы стен)
    const isolationFree = freeOf("isolation", /isolation/).filter((t) => !t.key.startsWith("remove_"));
    for (const t of isolationFree.slice(0, 3)) {
      await tryApply("isolation", t.key, A_CENTER, `isolation:${t.key}:center`);
      await tryRemove("isolation", "remove_isolation", `isolation:${t.key}:remove`);
    }
    if (!isolationFree.length) {
      attempts["isolation_wall"] = "нет свободных видимых apply-инструментов темы isolation на листе isolation";
      console.log("--- isolation: свободных видимых apply-инструментов нет");
    }

    // потолочная изоляция: isolation_ceiling_cotton (лист ceiling или isolation)
    const cotton = (sheets["ceiling"] ?? []).find((t) => t.key === "isolation_ceiling_cotton")
      ?? (sheets["isolation"] ?? []).find((t) => t.key === "isolation_ceiling_cotton");
    if (!cotton) {
      attempts["isolation_ceiling_cotton"] = "ключа isolation_ceiling_cotton нет в DOM (ни на ceiling, ни на isolation)";
      console.log("--- isolation_ceiling_cotton: нет в DOM");
    } else if (cotton.is_pro_class || cotton.group_is_pro || cotton.in_pro_keys) {
      attempts["isolation_ceiling_cotton"] = { blocked: "pro", visible: cotton.visible };
      console.log("--- isolation_ceiling_cotton: PRO — не кликается");
    } else {
      const sheet = (sheets["ceiling"] ?? []).some((t) => t.key === "isolation_ceiling_cotton") ? "ceiling" : "isolation";
      await tryApply(sheet, "isolation_ceiling_cotton", A_CENTER, `isolation_ceiling_cotton:${sheet}:center`);
      await tryRemove(sheet, "remove_isolation", "isolation_ceiling_cotton:remove");
    }
    summary.attempts = attempts;
    await shot(page, "429-recon-final").catch(() => {});
  } finally {
    mkdirSync(".orca-reports/tmp", { recursive: true });
    writeFileSync(OUT, JSON.stringify(summary, null, 1) + "\n");
    console.log("\nOUT:", OUT);
    await browser.close().catch(() => {});
  }
}

await main();
if (!keep) process.exit(0);
