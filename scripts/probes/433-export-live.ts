// 433: живая проба экспорта чертежей (project_export_pdf / project_export_png)
// на dev-объекте (PRO-аккаунт, тариф pro; механика $Printer — проба 430d).
//   Сценарий (≤ 3 прогонов):
//     1) PDF всех листов (без sheets — все непустые, путь по умолчанию exports);
//     2) PDF из 3 листов (sockets, water, radiators), orientation=l, cover.title/author;
//     3) PNG листа a ($Printer.png — клиентский).
//   Проверки файлов БЕЗ открытия PDF/PNG: сигнатура %PDF-, число страниц парсингом
//   /Type /Page, PNG — сигнатура \x89PNG + размеры из IHDR; bytes>0.
//   Экспорт не должен менять модель: canon-дифф модели сервера до/после и vs
//   бэкап-430; допуск — только заглушки скатов *_slopes {exist:false} (решение
//   координатора 430). Записей в модель нет: project_save НЕ вызывается.
//   READONLY-гард контрольного проекта; ID — только из env.
//   REMPLANNER_PROBE_OBJECT_ID=… REMPLANNER_PROBE_PLAN_ID=… \
//   REMPLANNER_PROBE_READONLY_ID=… REMPLANNER_PROBE_READONLY_PLAN_ID=… \
//   node scripts/probes/433-export-live.ts run
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { closeBrowser } from "../../src/browser.ts";
import { buildServer } from "../../src/server.ts";
import { ServerContext } from "../../src/server/context.ts";
import { loadModel, type LoadedModel } from "../../src/api.ts";
import { gitRepoRoot } from "../../src/repo-root.ts";
import type { EditorHandle } from "../../src/editor/adapter.ts";
import { canon } from "./probe-sig.ts";
import { assertEditorPlanMatch, probeWriteEnv, readonlyGuard, readonlyRefPath } from "./probe-guard.ts";

const ROOT = gitRepoRoot()!;
const TMP = join(ROOT, ".orca-reports", "tmp");
mkdirSync(TMP, { recursive: true });
setTimeout(() => { console.error("WATCHDOG"); process.exit(90); }, 45 * 60_000).unref();

const ctx = new ServerContext();
const server = buildServer(ctx);
const client = new Client({ name: "433-export-live", version: "0.0.0" });
const [ta, tb] = InMemoryTransport.createLinkedPair();
await Promise.all([server.connect(tb), client.connect(ta)]);
type TextContent = { content: { type: string; text?: string }[] };
const text = (r: unknown): string => ((r as TextContent).content ?? []).map((c) => (c.type === "text" ? c.text : "")).join("");
const call = async (name: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> => {
  const res = await client.callTool({ name, arguments: args }, undefined, { timeout: 600_000 });
  const body = text(res);
  if ((res as { isError?: boolean }).isError) throw new Error(`${name}: ${body.slice(0, 600)}`);
  return JSON.parse(body) as Record<string, unknown>;
};
const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
let exitCode = 0;
const check = (ok: boolean, msg: string): void => { console.log(`${ok ? "PASS" : "FAIL"}: ${msg}`); if (!ok) exitCode = 1; };
const editorOf = (): EditorHandle | null =>
  (ctx as unknown as { workspaceOrNull: { editorOrNull: () => EditorHandle | null } | null }).workspaceOrNull?.editorOrNull?.() ?? null;

/** Число страниц PDF парсингом объектов /Type /Page (не /Pages); файл НЕ открывается. */
function pdfPages(buf: Buffer): number | null {
  const matches = buf.toString("latin1").match(/\/Type\s*\/Page(?![sA-Za-z0-9_])/g);
  return matches && matches.length > 0 ? matches.length : null;
}

/** PNG: сигнатура + размеры из IHDR (файл НЕ открывается). */
function pngIhdr(buf: Buffer): { magic: boolean; width: number | null; height: number | null } {
  const magic = buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  if (!magic || buf.length < 24 || buf.subarray(12, 16).toString("latin1") !== "IHDR") return { magic, width: null, height: null };
  return { magic, width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

/** Канон-дифф двух моделей (короткий список путей). */
function canonDiff(a: unknown, b: unknown, out: string[], path = "$", depth = 0): void {
  const as = JSON.stringify(a), bs = JSON.stringify(b);
  if (as === bs) return;
  if (depth >= 5 || as === undefined || bs === undefined) { out.push(`${path}`); return; }
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) out.push(`${path}: len ${a.length} → ${b.length}`);
    for (let i = 0; i < Math.max(a.length, b.length); i++) canonDiff(a[i], b[i], out, `${path}[${i}]`, depth + 1);
    return;
  }
  if (a && b && typeof a === "object" && typeof b === "object") {
    for (const k of [...new Set([...Object.keys(a as object), ...Object.keys(b as object)])].sort())
      canonDiff((a as any)[k], (b as any)[k], out, `${path}.${k}`, depth + 1);
    return;
  }
  out.push(`${path}`);
}

let roGuard: Awaited<ReturnType<typeof readonlyGuard>> | null = null;
try {
  const ids = probeWriteEnv();
  const backupPath = join(ROOT, ".orca-reports", `backup-${ids.objectId}-430.json`);
  if (!existsSync(backupPath)) { console.error("нет бэкапа-430 — СТОП"); process.exit(1); }
  const backup = JSON.parse(readFileSync(backupPath, "utf8")) as LoadedModel;
  const bm = backup.model as Record<string, unknown>;
  roGuard = await readonlyGuard(ctx.session(), ids.readonlyId, ids.readonlyPlanId, readonlyRefPath(ids.readonlyId, ids.readonlyPlanId));
  await roGuard.assertUnchanged("before");

  // sig (canon) модели сервера ДО экспортов
  const before: LoadedModel = await loadModel(ctx.session(), ids.objectId, ids.planId);

  await call("project_open", { object_id: ids.objectId, plan_id: ids.planId });
  await call("render_plan", {});
  await assertEditorPlanMatch(editorOf(), ids.planId);
  check(true, "открытие dev-объекта + render_plan + гард плана");

  // === Сценарий 1: PDF всех листов (по умолчанию — все непустые) ===
  console.log("=== Сценарий 1: PDF всех листов (без sheets) ===");
  const pdf1 = await call("project_export_pdf", {}) as { path?: string; relative_path?: string; bytes?: number; pages?: number | null; sheets?: string[]; suggested_filename?: string };
  console.log(`ответ: path=${pdf1["relative_path"]} bytes=${pdf1["bytes"]} pages=${pdf1["pages"]} sheets=${(pdf1["sheets"] ?? []).length}`);
  const buf1 = pdf1["path"] !== undefined ? readFileSync(String(pdf1["path"])) : Buffer.alloc(0);
  const sig1 = buf1.subarray(0, 5).toString("latin1") === "%PDF-";
  const parsed1 = pdfPages(buf1);
  check(sig1, "PDF (все листы): сигнатура %PDF- есть");
  check((pdf1["bytes"] ?? 0) > 10_000, `PDF (все листы): bytes=${pdf1["bytes"]} > 10000`);
  check(parsed1 !== null && parsed1 >= 1, `PDF (все листы): страниц (парсинг /Type /Page): ${parsed1 ?? "null"}`);
  check(parsed1 !== null && parsed1 === (pdf1["sheets"] ?? []).length, `PDF (все листы): страницы (${parsed1}) == числу выбранных листов (${(pdf1["sheets"] ?? []).length})`);
  check((pdf1["sheets"] ?? []).length > 0, "PDF (все листы): редактор пометил непустые листы");

  await delay(3000);

  // === Сценарий 2: PDF из 3 листов, альбомная, с титулом ===
  console.log("=== Сценарий 2: PDF sockets+water+radiators, orientation=l, cover.title/author ===");
  const pdf2 = await call("project_export_pdf", {
    sheets: ["sockets", "water", "radiators"],
    orientation: "l",
    cover: { title: "Альбом для бригады 433", author: "remplanner-mcp" },
  }) as { path?: string; relative_path?: string; bytes?: number; pages?: number | null; sheets?: string[]; suggested_filename?: string };
  console.log(`ответ: path=${pdf2["relative_path"]} bytes=${pdf2["bytes"]} pages=${pdf2["pages"]} sheets=${JSON.stringify(pdf2["sheets"])}`);
  const buf2 = pdf2["path"] !== undefined ? readFileSync(String(pdf2["path"])) : Buffer.alloc(0);
  const parsed2 = pdfPages(buf2);
  check(buf2.subarray(0, 5).toString("latin1") === "%PDF-", "PDF (3 листа): сигнатура %PDF- есть");
  check((pdf2["bytes"] ?? 0) > 10_000, `PDF (3 листа): bytes=${pdf2["bytes"]} > 10000`);
  // бандл: on() → this.cover && this.addDocCover() — титул добавляет страницу
  // обложки к листам (прогон 433-1: pages=4 при 3 листах)
  const expected2 = (pdf2["sheets"] ?? []).length + 1;
  check(parsed2 === expected2, `PDF (3 листа): страниц (парсинг /Type /Page): ${parsed2} (ожидалось ${expected2} — 3 листа + обложка с титулом)`);
  const got2 = [...((pdf2["sheets"] ?? []) as string[])].sort();
  const want2 = ["radiators", "sockets", "water"].sort();
  check(JSON.stringify(got2) === JSON.stringify(want2), `PDF (3 листа): выбранные листы (без порядка) = radiators,sockets,water (${JSON.stringify(pdf2["sheets"])})`);

  await delay(3000);

  // === Сценарий 3: PNG листа a ===
  console.log("=== Сценарий 3: PNG листа a ===");
  const png = await call("project_export_png", { sheet: "a" }) as { path?: string; relative_path?: string; bytes?: number; sheets?: string[]; png?: { width: number | null; height: number | null }; suggested_filename?: string };
  console.log(`ответ: path=${png["relative_path"]} bytes=${png["bytes"]} png=${JSON.stringify(png["png"])}`);
  const buf3 = png["path"] !== undefined ? readFileSync(String(png["path"])) : Buffer.alloc(0);
  const ihdr = pngIhdr(buf3);
  check(ihdr.magic, "PNG листа a: сигнатура \\x89PNG есть");
  check(ihdr.width !== null && ihdr.width > 0 && ihdr.height !== null && ihdr.height > 0, `PNG листа a: размеры из IHDR: ${ihdr.width}x${ihdr.height}`);
  check((png["bytes"] ?? 0) > 10_000, `PNG листа a: bytes=${png["bytes"]} > 10000`);
  check(JSON.stringify(png["sheets"]) === JSON.stringify(["a"]), `PNG листа a: sheets=[a] (${JSON.stringify(png["sheets"])})`);

  // === Экспорт не меняет модель: canon-дифф после и vs бэкап-430 ===
  await delay(3000);
  const after: LoadedModel = await loadModel(ctx.session(), ids.objectId, ids.planId);
  const diffsBeforeAfter: string[] = [];
  canonDiff(canon(before.model), canon(after.model), diffsBeforeAfter);
  check(diffsBeforeAfter.length === 0, `sig (canon) модели сервера до/после экспортов: расхождений ${diffsBeforeAfter.length}${diffsBeforeAfter.length ? " — " + diffsBeforeAfter.slice(0, 5).join(" | ") : ""}`);
  const diffsBackup: string[] = [];
  canonDiff(canon(bm), canon(after.model), diffsBackup);
  const other = diffsBackup.filter((d) => !/slopes/.test(d));
  console.log(`канон-дифф vs бэкап-430: всего ${diffsBackup.length}, скаты ${diffsBackup.length - other.length}, иное ${other.length}`);
  check(other.length === 0, "канон-дифф vs бэкап-430: иного (не скаты) нет — сервер не изменён (политика координатора 430)");
  if (other.length > 0) { console.log("  иное:", other.slice(0, 10).join(" | ")); exitCode = 1; }
} catch (e) {
  console.error("ERROR:", String((e as Error).message).slice(0, 400));
  exitCode = 1;
} finally {
  try { if (roGuard !== null) await roGuard.checkFinal("итог"); }
  catch (fe) { console.error("finally НЕ УДАЛСЯ:", String((fe as Error).message).slice(0, 300)); exitCode = 1; }
  await closeBrowser().catch(() => {});
}
console.log("EXIT:", exitCode);
process.exit(exitCode);
