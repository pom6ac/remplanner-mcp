// 450-диагностика: что изменилось в контрольном проекте против эталона (только GET).
// Никаких записей. Печатает: save_id, sig, число расхождений канона и пути.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ServerContext } from "../../src/server/context.ts";
import { loadModel } from "../../src/api.ts";
import { gitRepoRoot } from "../../src/repo-root.ts";
import { canon, sig } from "./probe-sig.ts";

const ROOT = gitRepoRoot()!;
const readonlyId = process.env["REMPLANNER_PROBE_READONLY_ID"]!;
const readonlyPlanId = process.env["REMPLANNER_PROBE_READONLY_PLAN_ID"]!;
const h = (await import("node:crypto")).createHash("sha256").update(`${readonlyId}|${readonlyPlanId}`).digest("hex").slice(0, 12);
const refPath = join(ROOT, ".orca-reports", "tmp", `readonly-ref-${h}.json`);
const ref = JSON.parse(readFileSync(refPath, "utf8")) as { model: unknown; save_id: string };
const ctx = new ServerContext();
const cur = await loadModel(ctx.session(), readonlyId, readonlyPlanId);
console.log("ref save_id:", ref.save_id);
console.log("cur save_id:", cur.save_id);
console.log("sig ref:", (await import("node:crypto")).createHash("sha256").update(sig(ref.model)).digest("hex").slice(0, 16));
console.log("sig cur:", (await import("node:crypto")).createHash("sha256").update(sig(cur.model)).digest("hex").slice(0, 16));
const a = canon(structuredClone(ref.model)) as Record<string, unknown>;
const b = canon(structuredClone(cur.model)) as Record<string, unknown>;
const out: string[] = [];
function walk(x: unknown, y: unknown, path: string, depth = 0): void {
  const as = JSON.stringify(x), bs = JSON.stringify(y);
  if (as === bs) return;
  if (depth >= 5 || as === undefined || bs === undefined) { out.push(`${path}: REF=${as?.slice(0, 80)} CUR=${bs?.slice(0, 80)}`); return; }
  if (Array.isArray(x) && Array.isArray(y)) {
    if (x.length !== y.length) out.push(`${path}: len ${x.length} → ${y.length}`);
    for (let i = 0; i < Math.max(x.length, y.length); i++) walk(x[i], y[i], `${path}[${i}]`, depth + 1);
    return;
  }
  if (x && y && typeof x === "object" && typeof y === "object") {
    for (const k of [...new Set([...Object.keys(x as object), ...Object.keys(y as object)])].sort()) walk((x as Record<string, unknown>)[k], (y as Record<string, unknown>)[k], `${path}.${k}`, depth + 1);
    return;
  }
  out.push(`${path}: REF=${String(as).slice(0, 80)} CUR=${String(bs).slice(0, 80)}`);
}
walk(a, b, "$");
console.log("расхождений канона:", out.length);
for (const l of out.slice(0, 30)) console.log(" ", l);
process.exit(0);
