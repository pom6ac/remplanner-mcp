// 430-restore-slopes: точечная очистка ПУСТЫХ заглушек {exist:false} в
// plasters_slopes/isolations_slopes, созданных пробой 430b (ключей нет в бэкапе;
// записи exist:true не трогаются; удаление только своих ключей — правила 425/427).
// Открытие dev-объекта, удаление ключей-заглушек кодом редактора, save, reopen,
// sig vs бэкап-430. ID — только из env. Гард READONLY.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { closeBrowser } from "../../src/browser.ts";
import { buildServer } from "../../src/server.ts";
import { ServerContext } from "../../src/server/context.ts";
import { loadModel, type LoadedModel } from "../../src/api.ts";
import { gitRepoRoot } from "../../src/repo-root.ts";
import type { EditorHandle } from "../../src/editor/adapter.ts";
import { sig } from "./probe-sig.ts";
import { assertEditorPlanMatch, probeWriteEnv, readonlyGuard, readonlyRefPath } from "./probe-guard.ts";

const ROOT = gitRepoRoot()!;
const TMP = join(ROOT, ".orca-reports", "tmp");
setTimeout(() => { console.error("WATCHDOG"); process.exit(90); }, 15 * 60_000).unref();
const ctx = new ServerContext();
const server = buildServer(ctx);
const client = new Client({ name: "430-restore-slopes", version: "0.0.0" });
const [ta, tb] = InMemoryTransport.createLinkedPair();
await Promise.all([server.connect(tb), client.connect(ta)]);
type TextContent = { content: { type: string; text?: string }[] };
const text = (r: unknown): string => ((r as TextContent).content ?? []).map((c) => (c.type === "text" ? c.text : "")).join("");
const call = async (name: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> => {
  const res = await client.callTool({ name, arguments: args }, undefined, { timeout: 600_000 });
  if ((res as { isError?: boolean }).isError) throw new Error(`${name}: ${text(res).slice(0, 600)}`);
  return JSON.parse(text(res)) as Record<string, unknown>;
};
const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
let exitCode = 0;
const check = (ok: boolean, msg: string): void => { console.log(`${ok ? "PASS" : "FAIL"}: ${msg}`); if (!ok) exitCode = 1; };
const editorOf = (): EditorHandle | null =>
  (ctx as unknown as { workspaceOrNull: { editorOrNull: () => EditorHandle | null } | null }).workspaceOrNull?.editorOrNull?.() ?? null;

try {
  const ids = probeWriteEnv();
  const roGuard = await readonlyGuard(ctx.session(), ids.readonlyId, ids.readonlyPlanId, readonlyRefPath(ids.readonlyId, ids.readonlyPlanId));
  const backupPath = join(ROOT, ".orca-reports", `backup-${ids.objectId}-430.json`);
  if (!existsSync(backupPath)) { console.error("нет бэкапа-430 — СТОП"); process.exit(1); }
  const backup = JSON.parse(readFileSync(backupPath, "utf8")) as LoadedModel;
  const bm = backup.model as Record<string, unknown>;
  await roGuard.assertUnchanged("before");

  await call("project_open", { object_id: ids.objectId, plan_id: ids.planId });
  await call("render_plan", {});
  await assertEditorPlanMatch(editorOf(), ids.planId);
  const editor = editorOf();
  if (!editor) throw new Error("редактор не открыт");
  const page = editor.page;

  // Удаление только тех ключей-заглушек, которых нет в бэкапе, exist:false без частей
  const removed = await page.evaluate((backupModel) => {
    const out: string[] = [];
    const seen: string[] = [];
    const w = window as any;
    const roomsSrc = [w.ROOMS2, w.project?.rooms2].find((r: any) => r && Object.keys(r).length > 0);
    const rooms: any = roomsSrc ?? {};
    const bRooms: any = (backupModel as any)?.rooms2 ?? {};
    for (const rid of Object.keys(rooms)) {
      const r: any = rooms[rid];
      const rb = bRooms[rid] ?? {};
      for (const f of ["plasters_slopes", "isolations_slopes"]) {
        const dict = r[f];
        const bDict = rb[f] ?? {};
        if (!dict || typeof dict !== "object") continue;
        for (const k of Object.keys(dict)) {
          const v = dict[k];
          try {
            const plain = JSON.parse(JSON.stringify(v));
            if (seen.length < 8) seen.push(`${rid}.${f}.${k}: ${JSON.stringify(plain).slice(0, 160)}`);
            const hasParts = plain && plain.parts && Object.keys(plain.parts).length > 0;
            const shell = plain && plain.exist === false && !hasParts && plain.type === undefined;
            if (shell && !(k in bDict)) {
              delete dict[k];
              out.push(`${rid}.${f}.${k}`);
            }
          } catch { /* не сериализуется — не трогаем */ }
        }
      }
    }
    (window as any).__430_seen = seen;
    return out;
  }, bm);
  console.log(`удалено пустых заглушек (только своих, нет в бэкапе): ${removed.length}`);
  for (const r of removed) console.log(`  - ${r}`);
  const seen = await page.evaluate(() => (window as any).__430_seen ?? []);
  console.log("примеры записей словарей скатов (диагностика):");
  for (const s of seen) console.log(`  ? ${s}`);
  check(removed.length > 0, "найдены заглушки пробы 430b для удаления");

  await roGuard.assertUnchanged("save");
  const r = await call("project_save", {}) as { verified?: boolean };
  console.log(`save: verified=${String(r["verified"])}`);
  if (!r["verified"]) throw new Error("save не verified");
  await delay(5500);
  await call("project_open", { object_id: ids.objectId, plan_id: ids.planId });
  const got: LoadedModel = await loadModel(ctx.session(), ids.objectId, ids.planId);
  const same = sig(got.model) === sig(bm);
  check(same, `sig (итог) vs backup-430: ${same ? "OK" : "РАСХОЖДЕНИЕ"}`);
  if (!same) exitCode = 1;
} catch (e) {
  console.error("ERROR:", String((e as Error).message).slice(0, 400));
  exitCode = 1;
} finally {
  await closeBrowser().catch(() => {});
}
console.log("EXIT:", exitCode);
process.exit(exitCode);
