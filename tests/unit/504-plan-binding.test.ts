// 504: переключение «текущего» объекта сессии штатным переходом «открыть» из ЛК
// и связка с привязкой plan_id в project_open. Сервер привязывает страницу
// редактора и перечень планировок к cookie сессии (проба 504), поэтому при
// cookie на другой объект project_open переключает сессию штатно, прежде чем
// выбирать план. Источник привязки — ответ API модели (echo + тело модели);
// перечень страницы доказательством не служит.
import "./helpers/tmp-home.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ServerContext } from "../../src/server/context.ts";
import { projectTools } from "../../src/server/tools-projects.ts";
import { plannerObjectLinkFromClientHtml } from "../../src/api.ts";
import { STATE_PATH } from "../../src/config.ts";
import { saveSession } from "../../src/session.ts";
import type { LoadedModel } from "../../src/api.ts";
import type { Model } from "../../src/model/types.ts";

const ROOT = join(import.meta.dirname, "..", "..");

function fixtureModel(): Model {
  const env = JSON.parse(readFileSync(join(ROOT, "tests/fixtures/anon-rect-4000x3000.json"), "utf8")) as { model: Model };
  return structuredClone(env.model);
}

/** Фикстура с положительными id запрошенной пары (505 №5): тело модели
 * подтверждает привязку только id той же пары; у фикстуры id 0 — обезличен. */
function withPair(m: Model | Record<string, unknown>, oid: string, pid: string): Record<string, unknown> {
  return { ...m, id: oid, plan_id: pid } as unknown as Record<string, unknown>;
}

/** Сессия с cookies (аккаунтная — как живой state.json). */
function withCookies(cookies: Array<{ name: string; value: string }>): void {
  saveSession(STATE_PATH, {
    cookies: cookies.map((c) => ({ ...c, domain: "remplanner.ru", path: "/", expires: Math.floor(Date.now() / 1000) + 3600 })),
    account: true,
  });
}

const text = (r: { content: Array<{ type: string; text?: string }> }): string => r.content[0]?.text ?? "";

// --------------------------------------------- разметка ЛК → ссылка «открыть»

const CLIENT_HTML = [
  `<a class="open" href="/planner/oid111o222/">открыть</a>`,
  `<a class="open" href="/planner/oid123o456/">открыть</a>`,
  `<a href="/oid123o789o1/">гостевая</a>`,
].join("");

test("504: ссылка «открыть» — только запрошенного объекта, шаблон /planner/oid<id>o<token>/", () => {
  assert.equal(plannerObjectLinkFromClientHtml(CLIENT_HTML, "123"), "/planner/oid123o456/");
  assert.equal(plannerObjectLinkFromClientHtml(CLIENT_HTML, "111"), "/planner/oid111o222/");
  assert.equal(plannerObjectLinkFromClientHtml(CLIENT_HTML, "999"), null, "чужой объект — ссылки нет");
  assert.equal(plannerObjectLinkFromClientHtml(CLIENT_HTML, "12"), null, "частичный id не совпадает");
  assert.equal(plannerObjectLinkFromClientHtml(CLIENT_HTML, "abc"), null);
  // объект не подменяется токеном из гостевой ссылки другого шаблона
  assert.equal(plannerObjectLinkFromClientHtml(`<a href="/planner/oid123x456/">x</a>`, "123"), null);
});

// --------------------------------- project_open: переключение сессии и выбор плана

type SwitchCall = { objectId: string; setsCookies: boolean };

/** Контекст с подменой API модели и переключения сессии. */
function bindingCtx(opts: {
  model?: Record<string, unknown>;
  byPlan?: Record<string, Partial<LoadedModel>>;
  switch?: SwitchCall | null;
}): { ctx: ServerContext; modelGets: string[]; switches: string[] } {
  const modelGets: string[] = [];
  const switches: string[] = [];
  const loadModel = async (_s: unknown, oid: string, pid: string): Promise<LoadedModel> => {
    modelGets.push(`${oid}/${pid}`);
    const o = opts.byPlan?.[pid];
    return {
      object_id: o?.object_id ?? oid,
      plan_id: o?.plan_id ?? pid,
      save_id: o?.save_id ?? "5",
      units: "cm",
      data_empty: o?.data_empty ?? false,
      model: o?.model ?? withPair(opts.model ?? fixtureModel(), oid, pid),
    };
  };
  const switchSessionObject = opts.switch === null
    ? undefined
    : async (session: import("../../src/session.ts").SessionState, oid: string): Promise<import("../../src/api.ts").SessionObjectSwitch> => {
        switches.push(oid);
        if (opts.switch?.setsCookies) {
          // 505 №8: переход на КОПИИ сессии — cookies черновика возвращаются
          // результатом, живая сессия НЕ мутируется (реальный helper так и
          // работает: captureCookiesInto пишет в черновик)
          const cookie = (name: string, value: string) => ({ name, value, domain: "remplanner.ru", path: "/", expires: Math.floor(Date.now() / 1000) + 3600 });
          const cookies = [
            ...session.cookies.filter((c) => c.name !== "object_id" && c.name !== "object_plan_id"),
            cookie("object_id", oid),
            cookie("object_plan_id", "42"),
          ];
          return { cookies, planId: "42" };
        }
        return { cookies: session.cookies, planId: "" };
      };
  const ctx = new ServerContext({
    loadModel: loadModel as never,
    switchSessionObject: switchSessionObject as never,
    deps: { loadModel },
  });
  return { ctx, modelGets, switches };
}

test("504: cookie на чужой объект + явный plan_id — сессия переключается, проект открывается", async () => {
  // cookie указывает на объект 999; запрошена пара 123/777
  withCookies([{ name: "object_id", value: "999" }, { name: "object_plan_id", value: "42" }]);
  const { ctx, modelGets, switches } = bindingCtx({ switch: { objectId: "123", setsCookies: true } });
  const open = projectTools(ctx)["project_open"]!;
  const res = JSON.parse(text(await open.handler({ object_id: "123", plan_id: "777" }))) as { project: { planId: string }; warnings: string[] };
  assert.deepEqual(switches, ["123"], "сессия не переключена на запрошенный объект");
  assert.equal(res.project.planId, "777");
  assert.ok(!res.warnings.some((w) => w.includes("не переключен")));
  assert.ok(modelGets.includes("123/777"), "привязка проверяется по API модели");
});

test("504: cookie на чужой объект без plan_id — план из cookie ПОСЛЕ переключения (не «1»)", async () => {
  withCookies([{ name: "object_id", value: "999" }, { name: "object_plan_id", value: "42" }]);
  const { ctx, switches } = bindingCtx({ switch: { objectId: "123", setsCookies: true } });
  const open = projectTools(ctx)["project_open"]!;
  const res = JSON.parse(text(await open.handler({ object_id: "123" }))) as { project: { planId: string }; warnings: string[] };
  assert.deepEqual(switches, ["123"]);
  assert.equal(res.project.planId, "42", "после переключения cookie-ветка выбирает план объекта");
  assert.equal(res.warnings.length, 0);
});

test("504: cookie на тот же объект — переключения нет", async () => {
  withCookies([{ name: "object_id", value: "123" }, { name: "object_plan_id", value: "42" }]);
  const { ctx, switches } = bindingCtx({ switch: { objectId: "123", setsCookies: true } });
  const open = projectTools(ctx)["project_open"]!;
  await open.handler({ object_id: "123", plan_id: "777" });
  assert.deepEqual(switches, [], "переключение при совпадении объекта не выполняется");
});

test("504: сессия без аккаунтных cookies — переключения нет", async () => {
  withCookies([]);
  const { ctx, switches } = bindingCtx({ switch: { objectId: "123", setsCookies: true } });
  const open = projectTools(ctx)["project_open"]!;
  await open.handler({ object_id: "123", plan_id: "777" });
  assert.deepEqual(switches, []);
});

test("508 №8: ошибка обязательного переключения — открытие отменяется ДО принятия модели", async () => {
  withCookies([{ name: "object_id", value: "999" }, { name: "object_plan_id", value: "42" }]);
  const loadModel = async (_s: unknown, oid: string, pid: string): Promise<LoadedModel> => ({
    object_id: oid, plan_id: pid, save_id: "5", units: "cm", data_empty: false,
    model: withPair(fixtureModel(), oid, pid),
  });
  const ctx = new ServerContext({
    loadModel: loadModel as never,
    deps: { loadModel },
    switchSessionObject: (async (): Promise<string> => { throw new Error("сеть недоступна"); }) as never,
  });
  const open = projectTools(ctx)["project_open"]!;
  const res = JSON.parse(text(await open.handler({ object_id: "123", plan_id: "777" }))) as { code?: string; message?: string; project?: { planId: string }; warnings?: string[] };
  // 508 №8: смена объекта обязательна — при сбое перехода операция завершается,
  // модель НЕ принимается (прежний код открывал проект со старой сессией —
  // следующий render падал бы EDITOR_PROJECT_MISMATCH)
  assert.equal(res.code, "SITE_ERROR");
  assert.equal(res.project, undefined, "модель принята при сбое обязательного переключения");
  assert.ok(res.message?.includes("не переключен"));
});

test("504: привязка по API модели не зависит от cookie (fail-closed сохранён)", async () => {
  // после переключения сессии план всё равно проверяется: чужой план (echo
  // запрошенной пары, тело модели другого объекта) — NOT_FOUND
  withCookies([{ name: "object_id", value: "999" }, { name: "object_plan_id", value: "42" }]);
  const foreign = fixtureModel() as unknown as Record<string, unknown>;
  const { ctx } = bindingCtx({
    switch: { objectId: "123", setsCookies: true },
    byPlan: { "777": { model: { ...foreign, id: "888", plan_id: "777" } } },
  });
  const open = projectTools(ctx)["project_open"]!;
  const res = JSON.parse(text(await open.handler({ object_id: "123", plan_id: "777" }))) as { code?: string; details?: { reason?: string } };
  assert.equal(res.code, "NOT_FOUND");
  assert.equal(res.details?.reason, "model_body_mismatch");
});
