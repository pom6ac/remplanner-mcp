// 510 R3 (major): успех перехода «открыть» — только по ЭФФЕКТИВНОЙ (фильтр
// срока/домена, как в session.cookieHeader) object_id черновика после перехода.
// Сценарий ревьюера (исходное состояние 509-effective-cookies): живая аккаунтная
// cookie и истёкшая object_id, чьё ЗНАЧЕНИЕ равно запрошенному объекту B; на GET
// перехода сайт отвечает 302 с Location БЕЗ Set-Cookie объекта. Прежний код
// находил object_id сырым find по черновику (истёкшая запись со значением B),
// считал переход подтверждённым, и project_open с явным планом и совпавшими id
// тела открывал B, которого сайт не подтвердил — на сайте оставался прежний
// текущий объект, следующий render получал EDITOR_PROJECT_MISMATCH.
import "./helpers/tmp-home.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ServerContext } from "../../src/server/context.ts";
import { projectTools } from "../../src/server/tools-projects.ts";
import { planTools } from "../../src/server/tools-plan.ts";
import { switchSessionObject } from "../../src/api.ts";
import { STATE_PATH } from "../../src/config.ts";
import { saveSession, type SessionState } from "../../src/session.ts";
import type { LoadedModel } from "../../src/api.ts";
import type { Model } from "../../src/model/types.ts";

const ROOT = join(import.meta.dirname, "..", "..");

function fixtureModel(): Model {
  const env = JSON.parse(readFileSync(join(ROOT, "tests/fixtures/anon-rect-4000x3000.json"), "utf8")) as { model: Model };
  return structuredClone(env.model);
}

function withPair(m: Model | Record<string, unknown>, oid: string, pid: string): Record<string, unknown> {
  return { ...m, id: oid, plan_id: pid } as unknown as Record<string, unknown>;
}

const text = (r: { content: Array<{ type: string; text?: string }> }): string => r.content[0]?.text ?? "";

const HOUR = 3600;
const PAST = Math.floor(Date.now() / 1000) - 60;
const nowPlus = (s: number): number => Math.floor(Date.now() / 1000) + s;

/** Сессия: живая аккаунтная cookie + истёкшая object_id со значением ЗАПРОШЕННОГО B. */
function withExpiredObjectCookie(objectIdB: string): void {
  const cookies: SessionState["cookies"] = [
    { name: "object_id", value: objectIdB, domain: "remplanner.ru", path: "/", expires: PAST },
    { name: "object_plan_id", value: "42", domain: "remplanner.ru", path: "/", expires: nowPlus(HOUR) },
    { name: "sid", value: "live-session", domain: "remplanner.ru", path: "/", expires: nowPlus(HOUR) },
  ];
  saveSession(STATE_PATH, { cookies, account: true });
}

function stubFetch(routes: Array<{ match: (url: string) => boolean; respond: () => { status: number; headers?: [string, string][]; body?: string } }>): void {
  globalThis.fetch = (async (input: RequestInfo | URL): Promise<Response> => {
    const url = String(input);
    for (const r of routes) {
      if (r.match(url)) {
        const out = r.respond();
        const headers = new Headers();
        for (const [n, v] of out.headers ?? []) headers.append(n, v);
        return new Response(out.body ?? "", { status: out.status, headers });
      }
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
}

test("510 R3: настоящий переход с 302 без Set-Cookie объекта — отказ, прежний workspace сохранён", async () => {
  // старт: проект A открыт анонимно (переключение объекта не участвует)
  saveSession(STATE_PATH, { cookies: [], account: false });
  const anonLoadModel = async (_s: unknown, oid: string, pid: string): Promise<LoadedModel> => ({
    object_id: oid, plan_id: pid, save_id: "5", units: "cm", data_empty: false,
    model: withPair(fixtureModel(), oid, pid),
  });
  const anonCtx = new ServerContext({
    loadModel: anonLoadModel as never,
    deps: { loadModel: anonLoadModel, openEditor: (async () => { throw new Error("редактор в тесте не нужен"); }) as never },
  });
  await projectTools(anonCtx)["project_open"]!.handler({ object_id: "111", plan_id: "1" });
  const ws = anonCtx.workspace();
  const wallsA = Object.keys(fixtureModel().walls).length;

  // источник истины для project_open(B) — НАСТОЯЩИЙ switchSessionObject со стабом fetch:
  // объект B подтверждает ссылку, но переход отвечает 302 без Set-Cookie объекта
  withExpiredObjectCookie("555");
  stubFetch([
    { match: (u) => u.includes("/client/"), respond: () => ({ status: 200, body: `<html><body><a class="open" href="/planner/oid555o456/">открыть</a></body></html>` }) },
    { match: (u) => u.includes("/planner/oid555o456/"), respond: () => ({ status: 302, headers: [["location", "/planner/"]], body: "" }) },
  ]);
  let transportCalls = 0;
  const ctx = new ServerContext({
    loadModel: anonLoadModel as never,
    deps: { loadModel: anonLoadModel },
    switchSessionObject: (s, oid) => {
      transportCalls++;
      return switchSessionObject(s, oid);
    },
  });
  // сессия аккаунта читается из state.json при первом session();
  // handler ошибку возвращает результатом (isError), а не throw
  const openB = JSON.parse(text(await projectTools(ctx)["project_open"]!.handler({ object_id: "555", plan_id: "7" }))) as { code?: string };
  assert.equal(openB.code, "SITE_ERROR", `истёкшая object_id со значением B принята за подтверждение перехода (transport_calls=${transportCalls}): ${JSON.stringify(openB).slice(0, 160)}`);
  assert.equal(transportCalls, 1, "переход не выполнялся настоящим helper");

  // прежний workspace (A) сохранён: модель, project, dirty
  assert.equal(ws.project!.objectId, "111", "project сменился при неподтверждённом переходе");
  assert.equal(ws.project!.dirty, false, "dirty изменился при неподтверждённом переходе");
  const modelGet = planTools(anonCtx)["model_get"]!;
  const compact = JSON.parse(text(await modelGet.handler({}))) as { walls: unknown[] };
  assert.equal(compact.walls.length, wallsA, "геометрия прежнего workspace изменена");
  delete (globalThis as { fetch?: unknown }).fetch;
});
