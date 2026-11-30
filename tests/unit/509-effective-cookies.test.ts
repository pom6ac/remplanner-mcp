// 508 F3 (major): решения «объект уже выбран», «план из cookie» и «перечень
// подтверждает пару» принимаются по ЭФФЕКТИВНЫМ cookies запроса — с фильтром
// срока и домена, как в session.cookieHeader (effectiveCookieValue). Состояние
// может хранить истёкшую object_id при живой аккаунтной cookie: прежний код
// считал объект выбранным (пропускал переход), брал план из cookie и принимал
// перечень ДРУГОГО объекта как подтверждение пары.
import "./helpers/tmp-home.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ServerContext } from "../../src/server/context.ts";
import { projectTools } from "../../src/server/tools-projects.ts";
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

/**
 * Сессия: истёкшая object_id=123 (+ object_plan_id=42), живая аккаунтная cookie.
 * Сайт в это время держит ДРУГОЙ объект — его перечень содержит план 42.
 */
function withExpiredObjectCookie(): void {
  const cookies: SessionState["cookies"] = [
    { name: "object_id", value: "123", domain: "remplanner.ru", path: "/", expires: PAST },
    { name: "object_plan_id", value: "42", domain: "remplanner.ru", path: "/", expires: Math.floor(Date.now() / 1000) + HOUR },
    { name: "sid", value: "live-session", domain: "remplanner.ru", path: "/", expires: Math.floor(Date.now() / 1000) + HOUR },
  ];
  saveSession(STATE_PATH, { cookies, account: true });
}

test("508 F3: resolvePlanId — истёкшая object_id не делает план cookie выбранным", () => {
  withExpiredObjectCookie();
  const ctx = new ServerContext({});
  assert.equal(ctx.resolvePlanId("123", undefined, ctx.session()), "1", "план «42» взят из cookie при истёкшей object_id");
});

test("508 F3: истёкшая object_id — переход обязателен, план cookie не подставляется, перечень чужого объекта не подтверждает", async () => {
  withExpiredObjectCookie();
  let switches = 0;
  let requestedPlan = "";
  let plannerGets = 0;
  const loadModel = async (_s: unknown, oid: string, pid: string): Promise<LoadedModel> => {
    requestedPlan = pid;
    // echo пары запрошенный; тело подтверждает пару положительными id
    return { object_id: oid, plan_id: pid, save_id: "5", units: "cm", data_empty: false, model: withPair(fixtureModel(), oid, pid) };
  };
  const ctx = new ServerContext({
    loadModel: loadModel as never,
    deps: { loadModel },
    plannerPage: async () => {
      plannerGets++;
      // перечень ДРУГОГО объекта (сайт держит его), где план 42 формально есть —
      // прежний код принял бы его как подтверждение пары 123/42
      return `<div id="planner_subobjects"><a class="planner_subobjects_listing_item" data-plan_id="42" href="#">B</a></div>`;
    },
    switchSessionObject: (async (_s: unknown, oid: string) => {
      switches++;
      return {
        cookies: [
          { name: "object_id", value: oid, domain: "remplanner.ru", path: "/", expires: Math.floor(Date.now() / 1000) + HOUR },
          { name: "sid", value: "live-session", domain: "remplanner.ru", path: "/", expires: Math.floor(Date.now() / 1000) + HOUR },
        ],
        planId: "",
      };
    }) as never,
  });
  const open = projectTools(ctx)["project_open"]!;
  const res = JSON.parse(text(await open.handler({ object_id: "123" }))) as { project?: { planId: string }; code?: string };
  assert.equal(switches, 1, "истёкшая object_id не считается выбранным объектом — перехода не было");
  assert.equal(requestedPlan, "1", "план «42» запрошен по истёкшей cookie");
  assert.equal(plannerGets, 0, "перечень читался для подтверждения пары");
  assert.equal(res.project?.planId, "1", "проект открыт не с планом «1»");
});
