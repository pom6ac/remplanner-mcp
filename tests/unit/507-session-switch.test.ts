// 505 №8 (major): переход «открыть» — на КОПИИ сессии, с проверкой
// полученных object_id/plan после перехода; смена проекта сериализуется
// (мьютекс на open); сессия публикуется только вместе с проверенной моделью;
// при неудаче сессия не меняется. Сценарий с ранее открытым редактором.
import "./helpers/tmp-home.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ServerContext } from "../../src/server/context.ts";
import { projectTools } from "../../src/server/tools-projects.ts";
import { switchSessionObject } from "../../src/api.ts";
import { STATE_PATH } from "../../src/config.ts";
import { saveSession, type SessionState, type SessionCookie } from "../../src/session.ts";
import type { LoadedModel } from "../../src/api.ts";
import type { Model } from "../../src/model/types.ts";

const ROOT = join(import.meta.dirname, "..", "..");

function fixtureModel(): Model {
  const env = JSON.parse(readFileSync(join(ROOT, "tests/fixtures/anon-rect-4000x3000.json"), "utf8")) as { model: Model };
  return structuredClone(env.model);
}

/** Фикстура с положительными id запрошенной пары (505 №5). */
function withPair(m: Model, oid: string, pid: string): Record<string, unknown> {
  return { ...m, id: oid, plan_id: pid } as unknown as Record<string, unknown>;
}

function withCookies(cookies: Array<{ name: string; value: string }>): SessionState {
  const session: SessionState = {
    cookies: cookies.map((c) => ({ ...c, domain: "remplanner.ru", path: "/", expires: Math.floor(Date.now() / 1000) + 3600 })),
    account: true,
  };
  saveSession(STATE_PATH, session);
  return session;
}

const text = (r: { content: Array<{ type: string; text?: string }> }): string => r.content[0]?.text ?? "";
const cookieValue = (s: SessionState, name: string): string =>
  (s.cookies as { name: string; value: string }[]).find((c) => c.name === name)?.value ?? "";

const CLIENT_HTML = `<html><body><a class="open" href="/planner/oid123o456/">открыть</a></body></html>`;

// ------------------------- api.switchSessionObject: копия сессии и проверка

function stubFetch(routes: Array<{ match: (url: string) => boolean; respond: () => { status: number; headers?: [string, string][]; body?: string } | Response }>): void {
  globalThis.fetch = (async (input: RequestInfo | URL): Promise<Response> => {
    const url = String(input);
    for (const r of routes) {
      if (r.match(url)) {
        const out = r.respond();
        if (out instanceof Response) return out;
        // массив кортежей: повторные set-cookie не склеиваются в один заголовок
        const headers = new Headers();
        for (const [n, v] of out.headers ?? []) headers.append(n, v);
        return new Response(out.body ?? "", { status: out.status, headers });
      }
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
}

test("505 №8: переход на копии сессии — cookies сессии не меняются, результат проверен", async () => {
  const session = withCookies([{ name: "object_id", value: "999" }, { name: "object_plan_id", value: "7" }]);
  const original = JSON.stringify(session.cookies);
  stubFetch([
    { match: (u) => u.includes("/client/"), respond: () => ({ status: 200, body: CLIENT_HTML }) },
    {
      match: (u) => u.includes("/planner/oid123o456/"),
      respond: () => ({
        status: 200,
        headers: [
          ["set-cookie", "object_id=123; Path=/; Domain=remplanner.ru"],
          ["set-cookie", "object_plan_id=42; Path=/; Domain=remplanner.ru"],
          ["set-cookie", "sid_rotated=ROTATED; Path=/; Domain=remplanner.ru"],
        ],
        body: "<html>редактор</html>",
      }),
    },
  ]);
  try {
    const switched = await switchSessionObject(session, "123");
    assert.equal(switched.planId, "42");
    assert.equal(cookieValue({ cookies: switched.cookies, account: true } as SessionState, "object_id"), "123");
    assert.equal(JSON.stringify(session.cookies), original, "живая сессия изменилась при переходе");
  } finally {
    delete (globalThis as { fetch?: unknown }).fetch;
  }
});

test("505 №8: ссылки «открыть» нет — ошибка, сессия не меняется", async () => {
  const session = withCookies([{ name: "object_id", value: "999" }]);
  const original = JSON.stringify(session.cookies);
  stubFetch([{ match: (u) => u.includes("/client/"), respond: () => ({ status: 200, body: "<html>без ссылок</html>" }) }]);
  try {
    await assert.rejects(switchSessionObject(session, "123"), (e: unknown) => (e as { code?: string }).code === "NOT_FOUND");
    assert.equal(JSON.stringify(session.cookies), original, "сессия изменилась при неудавшемся переходе");
  } finally {
    delete (globalThis as { fetch?: unknown }).fetch;
  }
});

test("505 №8: ответ без нужного Set-Cookie (объект не подтверждён) — ошибка, сессия не меняется", async () => {
  const session = withCookies([{ name: "object_id", value: "999" }]);
  const original = JSON.stringify(session.cookies);
  stubFetch([
    { match: (u) => u.includes("/client/"), respond: () => ({ status: 200, body: CLIENT_HTML }) },
    { match: (u) => u.includes("/planner/oid123o456/"), respond: () => ({ status: 200, body: "<html>редактор без cookies</html>" }) },
  ]);
  try {
    await assert.rejects(switchSessionObject(session, "123"), (e: unknown) => (e as { code?: string }).code === "SITE_ERROR");
    assert.equal(JSON.stringify(session.cookies), original, "сессия изменилась при непроверенном переходе");
  } finally {
    delete (globalThis as { fetch?: unknown }).fetch;
  }
});

// ----------------------- project_open: публикация сессии только с моделью

function openCtx(opts: { echo?: (oid: string, pid: string) => { object_id: string; plan_id: string }; fail?: boolean } = {}): { ctx: ServerContext; session: SessionState } {
  const session = withCookies([{ name: "object_id", value: "999" }, { name: "object_plan_id", value: "7" }]);
  const echo = opts.echo ?? ((oid, pid) => ({ object_id: oid, plan_id: pid }));
  const loadModel = async (_s: unknown, oid: string, pid: string): Promise<LoadedModel> => {
    const e = echo(oid, pid);
    return { object_id: e.object_id, plan_id: e.plan_id, save_id: "5", units: "cm", data_empty: false, model: withPair(fixtureModel(), oid, pid) };
  };
  const cookie = (name: string, value: string) => ({ name, value, domain: "remplanner.ru", path: "/", expires: Math.floor(Date.now() / 1000) + 3600 });
  const ctx = new ServerContext({
    loadModel: loadModel as never,
    deps: { loadModel },
    switchSessionObject: (async (_s: unknown, oid: string) => ({
      cookies: [cookie("object_id", oid), cookie("object_plan_id", "42")],
      planId: "42",
    })) as never,
  });
  return { ctx, session };
}

test("505 №8: успешное открытие публикует cookies перехода в живую сессию", async () => {
  const { ctx } = openCtx({});
  const res = JSON.parse(text(await projectTools(ctx)["project_open"]!.handler({ object_id: "123", plan_id: "777" }))) as { project?: { planId: string } };
  assert.equal(res.project?.planId, "777");
  const live = ctx.session();
  assert.equal(cookieValue(live, "object_id"), "123", "cookies перехода не опубликованы вместе с моделью");
  assert.equal(cookieValue(live, "object_plan_id"), "42");
});

test("505 №8: неудачное открытие (чужая пара) — сессия не меняется", async () => {
  const { ctx } = openCtx({ echo: (oid, _pid) => ({ object_id: oid, plan_id: "42" }) });
  const res = JSON.parse(text(await projectTools(ctx)["project_open"]!.handler({ object_id: "123", plan_id: "777" }))) as { code?: string };
  assert.equal(res.code, "NOT_FOUND");
  assert.equal(cookieValue(ctx.session(), "object_id"), "999", "cookies осели в сессии, хотя workspace прежний");
});

test("505 №8: пересекающиеся открытия сериализованы (мьютекс на open)", async () => {
  withCookies([]);
  let inside = 0;
  let overlapped = false;
  const loadModel = async (_s: unknown, oid: string, pid: string): Promise<LoadedModel> => {
    if (inside > 0) overlapped = true; // второй снимок читается, пока первый не применён
    inside++;
    await new Promise((r) => setTimeout(r, 20));
    inside--;
    return { object_id: oid, plan_id: pid, save_id: "5", units: "cm", data_empty: false, model: withPair(fixtureModel(), oid, pid) };
  };
  const ctx = new ServerContext({ loadModel: loadModel as never, deps: { loadModel } });
  const open = projectTools(ctx)["project_open"]!;
  await Promise.all([
    open.handler({ object_id: "123", plan_id: "1" }),
    open.handler({ object_id: "123", plan_id: "42" }),
  ]);
  assert.equal(overlapped, false, "второе открытие началось до применения первого (мьютекс не работает)");
});

test("505 №8: ранее открытый редактор — успешная смена проекта закрывает его, неудача оставляет", async () => {  let closed = 0;
  const editor = {
    objectId: "123", planId: "1",
    async normalize(model: unknown) {
      const walls = (model as { walls: Record<string, unknown> }).walls;
      return { model: structuredClone(model) as Record<string, unknown>, rooms: [], before: { walls: Object.keys(walls).length, holes: 0, items: 0 }, after: { walls: Object.keys(walls).length, holes: 0, items: 0 } };
    },
    async save() { return { ok: true, saveId: "s2", conflict: false }; },
    async renderPng() { return Buffer.from(""); },
    async compatInfo() { return { global_version: "1", planner_version: "3", bundles: [], object_id: "123", plan_id: "1", present: {} }; },
    async close() { closed++; },
  };
  const session = withCookies([]);
  const loadModel = async (_s: unknown, oid: string, pid: string): Promise<LoadedModel> =>
    ({ object_id: oid, plan_id: pid, save_id: "5", units: "cm", data_empty: false, model: withPair(fixtureModel(), oid, pid) });
  const ctx = new ServerContext({
    loadModel: loadModel as never,
    deps: {
      loadModel,
      openEditor: async () => editor,
    } as never,
  });
  const open = projectTools(ctx)["project_open"]!;
  await open.handler({ object_id: "123", plan_id: "1" });
  const ws = ctx.workspace();
  await ws.ensureEditor();
  assert.equal(closed, 0);
  // неудачная смена проекта: редактор прежнего проекта не тронут
  const failing = async (_s: unknown, _oid: string, _pid: string): Promise<LoadedModel> => {
    throw new Error("сеть недоступна");
  };
  const ctx2 = new ServerContext({
    loadModel: failing as never,
    deps: { loadModel: failing } as never,
  });
  await projectTools(ctx2)["project_open"]!.handler({ object_id: "123", plan_id: "42" }).catch(() => {});
  assert.equal(closed, 0, "редактор закрыт при неудавшемся открытии");
  // успешная смена пары: редактор, открытый на другой паре, закрывается
  await ws.save().catch(() => {}); // редактор ещё жив
  await open.handler({ object_id: "123", plan_id: "42" });
  assert.equal(closed, 1, "редактор прежней пары не закрыт при успешной смене проекта");
  void session;
});
