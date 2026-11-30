// 508 F4 (major): переход «открыть», меняющий только object_id (Set-Cookie без
// object_plan_id), удаляет ПРЕЖНЮЮ cookie плана из результата. Прежний код
// оставля её в копии сессии: resolvePlanId принимал её за план нового объекта
// (cookie object_id уже совпадал) и открывал GET с планом ПРЕЖНЕГО объекта —
// ложный NOT_FOUND. Тест настоящего helper (switchSessionObject) со стабом
// fetch, у которого в ответе только Set-Cookie объекта.
import "./helpers/tmp-home.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { switchSessionObject } from "../../src/api.ts";
import type { SessionState } from "../../src/session.ts";

const CLIENT_HTML = `<html><body><a class="open" href="/planner/oid123o456/">открыть</a></body></html>`;

const text = (r: { content: Array<{ type: string; text?: string }> }): string => r.content[0]?.text ?? "";
void text;

test("508 F4: Set-Cookie только объекта — прежняя object_plan_id удалена, planId пуст", async () => {
  const session: SessionState = {
    cookies: [
      { name: "object_id", value: "999", domain: "remplanner.ru", path: "/", expires: -1 },
      { name: "object_plan_id", value: "7", domain: "remplanner.ru", path: "/", expires: -1 },
      { name: "sid", value: "keep", domain: "remplanner.ru", path: "/", expires: -1 },
    ],
    account: true,
  };
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL): Promise<Response> => {
    const url = String(input);
    if (url.includes("/client/")) return new Response(CLIENT_HTML, { status: 200 });
    if (url.includes("/planner/oid123o456/")) {
      // сервер подтвердил ТОЛЬКО объект: Set-Cookie object_id, плана нет
      const headers = new Headers();
      headers.append("set-cookie", "object_id=123; Path=/; Domain=remplanner.ru");
      return new Response("<html>редактор</html>", { status: 200, headers });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  try {
    const switched = await switchSessionObject(session, "123");
    assert.equal(switched.planId, "", "план прежнего объекта остался в результате перехода");
    const planCookie = switched.cookies.find((c) => c.name === "object_plan_id");
    assert.equal(planCookie, undefined, "прежняя cookie плана осталась в cookies перехода");
    // объект подтверждён, живая сессия не изменилась
    assert.equal(switched.cookies.find((c) => c.name === "object_id")?.value, "123");
    assert.equal(session.cookies.find((c) => c.name === "object_id")?.value, "999");
    // sid не потерян
    assert.equal(switched.cookies.find((c) => c.name === "sid")?.value, "keep");
  } finally {
    globalThis.fetch = original;
  }
});

test("508 F4: Set-Cookie с планом — свежая object_plan_id сохраняется (регресс)", async () => {
  const session: SessionState = {
    cookies: [
      { name: "object_id", value: "999", domain: "remplanner.ru", path: "/", expires: -1 },
      { name: "object_plan_id", value: "7", domain: "remplanner.ru", path: "/", expires: -1 },
    ],
    account: true,
  };
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL): Promise<Response> => {
    const url = String(input);
    if (url.includes("/client/")) return new Response(CLIENT_HTML, { status: 200 });
    if (url.includes("/planner/oid123o456/")) {
      const headers = new Headers();
      headers.append("set-cookie", "object_id=123; Path=/; Domain=remplanner.ru");
      headers.append("set-cookie", "object_plan_id=42; Path=/; Domain=remplanner.ru");
      return new Response("<html>редактор</html>", { status: 200, headers });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  try {
    const switched = await switchSessionObject(session, "123");
    assert.equal(switched.planId, "42");
    assert.equal(switched.cookies.find((c) => c.name === "object_plan_id")?.value, "42");
  } finally {
    globalThis.fetch = original;
  }
});
