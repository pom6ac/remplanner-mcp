// 430-dbg2: канонический дифф (probe-sig.canon) бэкап-430 против текущей модели.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ServerContext } from "../../src/server/context.ts";
import { loadModel } from "../../src/api.ts";
import { gitRepoRoot } from "../../src/repo-root.ts";
import { canon } from "./probe-sig.ts";

const ROOT = gitRepoRoot()!;
const objectId = process.env["REMPLANNER_PROBE_OBJECT_ID"]!;
const planId = process.env["REMPLANNER_PROBE_PLAN_ID"]!;
const ctx = new ServerContext();
const beforePath = join(ROOT, ".orca-reports", `backup-${objectId}-430.json`);
if (!existsSync(beforePath)) { console.error("нет бэкапа"); process.exit(1); }
const before = JSON.parse(readFileSync(beforePath, "utf8"));
const after = await loadModel(ctx.session(), objectId, planId);
const cb = canon(before.model) as any;
const ca = canon(after.model) as any;
const out: string[] = [];
function walk(a: any, b: any, path: string, depth = 0): void {
  const as = JSON.stringify(a), bs = JSON.stringify(b);
  if (as === bs) return;
  if (depth >= 5) { out.push(`${path}: B=${as?.slice(0, 200)} A=${bs?.slice(0, 200)}`); return; }
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) out.push(`${path}: len ${a.length} → ${b.length}`);
    const n = Math.max(a.length, b.length);
    for (let i = 0; i < n; i++) walk(a[i], b[i], `${path}[${i}]`, depth + 1);
    return;
  }
  if (a && b && typeof a === "object" && typeof b === "object") {
    for (const k of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) walk(a[k], b[k], `${path}.${k}`, depth + 1);
    return;
  }
  out.push(`${path}: B=${String(as)?.slice(0, 200)} A=${String(bs)?.slice(0, 200)}`);
}
walk(cb, ca, "$");
console.log(`канонических расхождений: ${out.length}`);
for (const l of out.slice(0, 40)) console.log(l);
writeFileSync(join(ROOT, ".orca-reports", "tmp", "430-canon-diff.json"), JSON.stringify(out, null, 1) + "\n");
