// 505 №1 (blocker): токен перехода «открыть» расположен в pathname ссылки
// /planner/oid<id>o<token>/ — раньше он попадал в сообщения ошибок транспорта
// (safePath удалял только query) и в warnings ответа MCP (project_open копировал
// e.message неудавшегося переключения). Тесты: маска в общем форматтере и
// синтетический маркер на уровне ответа MCP (ни в warnings, ни в ошибках).
import "./helpers/tmp-home.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { safePath } from "../../src/http.ts";
import { ServerContext } from "../../src/server/context.ts";
import { projectTools } from "../../src/server/tools-projects.ts";
import { STATE_PATH } from "../../src/config.ts";
import { saveSession, type SessionState } from "../../src/session.ts";
import { switchSessionObject, type LoadedModel } from "../../src/api.ts";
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

function withCookies(cookies: Array<{ name: string; value: string }>): void {
  saveSession(STATE_PATH, {
    cookies: cookies.map((c) => ({ ...c, domain: "remplanner.ru", path: "/", expires: Math.floor(Date.now() / 1000) + 3600 })),
    account: true,
  });
}

const text = (r: { content: Array<{ type: string; text?: string }> }): string => r.content[0]?.text ?? "";

// Синтетический маркер: форма токена перехода (oid<id>o<токен ≥6 символов>).
const MARKER = "oid123oQw7AbC9Xz";

// Короткий синтетический токен (3 символа) — как отдаёт ЛК (api.ts допускает \d+).
const CLIENT_HTML_SHORT = `<html><body><a class="open" href="/planner/oid123o456/">открыть</a></body></html>`;

test("505 №1: safePath маскирует маршрут перехода (pathname), query и так удалён", () => {
  const p = `/planner/${MARKER}/?next=%2Fclient%2F`;
  const masked = safePath(p);
  assert.ok(!masked.includes(MARKER), "токен перехода в сообщении ошибки");
  assert.ok(!masked.includes("next="), "query в сообщении ошибки");
  assert.ok(masked.includes("/planner/oid…/"), "осталась только метка маршрута");
  // обычные маршруты не трогаются
  assert.equal(safePath("/setup/api/planner/?object_id=1"), "/setup/api/planner/");
  assert.equal(safePath("/client/"), "/client/");
});

test("505 №1: safePath короткий — маска не вырезается лимитом длины", () => {
  const longTail = "x".repeat(300);
  const p = `/planner/${MARKER}/${longTail}`;
  const masked = safePath(p);
  assert.ok(!masked.includes("o" + "AbC9Xz"), "обрезка не вернула хвост токена");
});

// 508 №1 (blocker): api.ts принимает числовой токен ЛЮБОЙ длины
// (/planner/oid<id>o<\d+>/), а safePath маскировал только от 6 символов —
// короткий токен сохранялся в сообщении ошибки транспорта.
const SHORT_MARKER = "oid123o456";

test("508 №1: safePath маскирует короткий токен (меньше 6 символов)", () => {
  const masked = safePath(`/planner/${SHORT_MARKER}/`);
  assert.ok(!masked.includes(SHORT_MARKER), "короткий токен в сообщении ошибки");
  assert.ok(masked.includes("/planner/oid…/"), "осталась только метка маршрута");
});

test("508 №1: короткий токен не проходит через настоящий транспорт (стаб fetch) в ошибку switchSessionObject", async () => {
  const session: SessionState = {
    cookies: [{ name: "object_id", value: "999", domain: "remplanner.ru", path: "/", expires: -1 }],
    account: true,
  };
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL): Promise<Response> => {
    const url = String(input);
    if (url.includes("/client/")) {
      return new Response(CLIENT_HTML_SHORT, { status: 200 });
    }
    if (url.includes("/planner/oid123o456/")) {
      // ошибка транспорта на ссылке перехода: сообщение формирует safePath
      return new Response("server error", { status: 500 });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  try {
    await assert.rejects(
      switchSessionObject(session, "123"),
      (e: unknown) => {
        const msg = e instanceof Error ? e.message : String(e);
        assert.ok(!msg.includes(SHORT_MARKER), `короткий токен в сообщении ошибки транспорта: ${msg}`);
        assert.ok(msg.includes("/planner/oid…/"), `в ошибке ожидается маска маршрута, получено: ${msg}`);
        return true;
      },
    );
  } finally {
    globalThis.fetch = original;
  }
});

test("505 №1: маркер не попадает в ответ MCP project_open ни в warnings, ни в ошибки", async () => {
  // cookie на чужой объект → сработает переключение; инъекция бросает ошибку,
  // чьё сообщение содержит синтетический маркер (как e.message транспорта)
  withCookies([{ name: "object_id", value: "999" }, { name: "object_plan_id", value: "42" }]);
  const loadModel = async (_s: unknown, oid: string, pid: string): Promise<LoadedModel> => ({
    object_id: oid, plan_id: pid, save_id: "5", units: "cm", data_empty: false,
    model: withPair(fixtureModel(), oid, pid),
  });
  const ctx = new ServerContext({
    loadModel: loadModel as never,
    deps: { loadModel },
    switchSessionObject: (async (): Promise<string> => {
      throw new Error(`сайт ответил 403 на /planner/${MARKER}/ (синтетический маркер)`);
    }) as never,
  });
  const open = projectTools(ctx)["project_open"]!;
  // 508 №8: сбой обязательного переключения — открытие отменяется (модель
  // не принимается), маркера в ответе ошибки нет
  const res = JSON.parse(text(await open.handler({ object_id: "123", plan_id: "777" }))) as { code?: string; warnings?: string[]; message?: string };
  assert.equal(res.code, "SITE_ERROR", "сбой обязательного переключения должен завершать операцию");
  assert.equal(res["project" as keyof typeof res], undefined, "модель принята при сбое переключения");
  assert.ok(!JSON.stringify(res).includes(MARKER), "маркер в ответе MCP");
  assert.ok(res.message?.includes("не переключен") && res.message.includes("SITE_ERROR"), "фиксированный код вместо сообщения транспорта");

  // ошибочное открытие: маркер не в сообщении ошибки MCP
  const failing = async (_s: SessionState, _o: string, _p: string): Promise<LoadedModel> => {
    throw new Error(`сетевая ошибка при запросе /planner/${MARKER}`);
  };
  const ctx2 = new ServerContext({
    loadModel: failing as never,
    deps: { loadModel: failing },
    switchSessionObject: (async (): Promise<string> => {
      throw new Error(`сайт ответил 403 на /planner/${MARKER}`);
    }) as never,
  });
  const open2 = projectTools(ctx2)["project_open"]!;
  const err = JSON.parse(text(await open2.handler({ object_id: "123", plan_id: "777" }))) as { message?: string };
  assert.ok(!JSON.stringify(err).includes(MARKER), "маркер в сообщении ошибки MCP");
});
