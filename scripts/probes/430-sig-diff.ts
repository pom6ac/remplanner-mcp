// 430-dbg: разбор sig-расхождения после restore (430b): текущая модель сервера
// против бэкапа — только изменённые пути. Только чтение (GET), записей нет.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ServerContext } from "../../src/server/context.ts";
import { loadModel } from "../../src/api.ts";
import { gitRepoRoot } from "../../src/repo-root.ts";

const ROOT = gitRepoRoot()!;
const objectId = process.env["REMPLANNER_PROBE_OBJECT_ID"]!;
const planId = process.env["REMPLANNER_PROBE_PLAN_ID"]!;
const ctx = new ServerContext();
const before = JSON.parse(readFileSync(join(ROOT, ".orca-reports", `backup-${objectId}-430.json`), "utf8"));
const after = await loadModel(ctx.session(), objectId, planId);

type Node = unknown;
function walk(a: Node, b: Node, path: string, out: string[], depth = 0): void {
  const as = JSON.stringify(a), bs = JSON.stringify(b);
  if (as === bs) return;
  if (depth >= 4 || as === undefined || bs === undefined) { out.push(`${path}: BEFORE=${as?.slice(0, 120)} AFTER=${bs?.slice(0, 120)}`); return; }
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) { out.push(`${path}: len ${a.length} → ${b.length}`); }
    const n = Math.max(a.length, b.length);
    for (let i = 0; i < n; i++) walk(a[i], b[i], `${path}[${i}]`, out, depth + 1);
    return;
  }
  if (a && b && typeof a === "object" && typeof b === "object") {
    const keys = [...new Set([...Object.keys(a as object), ...Object.keys(b as object)])];
    for (const k of keys) walk((a as any)[k], (b as any)[k], `${path}.${k}`, out, depth + 1);
    return;
  }
  out.push(`${path}: BEFORE=${String(JSON.stringify(a))?.slice(0, 120)} AFTER=${String(JSON.stringify(b))?.slice(0, 120)}`);
}
const out: string[] = [];
walk(before.model, after.model, "$", out);
console.log(`изменённых путей: ${out.length}`);
for (const line of out.slice(0, 60)) console.log(line);
writeFileSync(join(ROOT, ".orca-reports", "tmp", "430-sig-diff.json"), JSON.stringify(out, null, 1) + "\n");
process.exit(0);
