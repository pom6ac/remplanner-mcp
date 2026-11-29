// 430-readonly-sig: контрольный GET READONLY-проекта (REMPLANNER_PROBE_READONLY_ID и
// REMPLANNER_PROBE_READONLY_PLAN_ID из env, отказ без них — как в остальных пробах) —
// только чтение, один GET в конце этапа 430 (правило задания). Печатает sig и
// сверяет с эталоном readonly-ref-<hash>.json (roGuard-канон); записей нет.
import { ServerContext } from "../../src/server/context.ts";
import { loadModel } from "../../src/api.ts";
import { probeWriteEnv, readonlyRefPath } from "./probe-guard.ts";
import { sig } from "./probe-sig.ts";

const ctx = new ServerContext();
const ids = probeWriteEnv();
const refPath = readonlyRefPath(ids.readonlyId, ids.readonlyPlanId);
const got = await loadModel(ctx.session(), ids.readonlyId, ids.readonlyPlanId);
console.log(`readonly GET OK: plan_id=${ids.readonlyPlanId} global_version=${String((got.model as { global_version?: unknown })["global_version"] ?? "?")}`);
const { createHash } = await import("node:crypto");
const sigHash = (m: unknown): string => createHash("sha256").update(sig(m)).digest("hex").slice(0, 16);
console.log(`sig (sha256, 16): ${sigHash(got.model)}`);
try {
  const { readFileSync } = await import("node:fs");
  const ref = JSON.parse(readFileSync(refPath, "utf8"));
  const same = sig(ref.model ?? ref) === sig(got.model);
  console.log(`sig vs эталон readonly-ref: ${same ? "OK (не изменился)" : "РАСХОЖДЕНИЕ"}`);
} catch {
  console.log("эталон readonly-ref отсутствует — сверка невозможна (это не ошибка пробы)");
}
process.exit(0);
