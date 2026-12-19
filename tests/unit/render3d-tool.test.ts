// T23: render_3d на уровне MCP-инструмента без Chrome: регистрация, тарифный гейт,
// офлайн-режим и схема аргументов. Живой снимок проверяется живой приёмкой.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { McpError } from "../../src/errors.ts";
import { sceneCamera, resolveRoom } from "../../src/render3d.ts";
import { planTools } from "../../src/server/tools-plan.ts";
import { projectTools } from "../../src/server/tools-projects.ts";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildServer } from "../../src/server.ts";
import { ServerContext } from "../../src/server/context.ts";

const ROOT = join(import.meta.dirname, "..", "..");
const FIXTURE = join(ROOT, "tests/fixtures/editor-corridor-3rooms.json");

type ToolCallResult = { isError?: boolean; content?: { type: string; text?: string }[] };

async function start(tariff: "free" | "pro"): Promise<Client> {
  const ctx = new ServerContext({ offlineFixture: FIXTURE, offlineTariff: tariff, offlineAnon: false });
  const server = buildServer(ctx);
  const client = new Client({ name: "render3d", version: "0.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
  return client;
}

function errCode(result: unknown): string {
  assert.equal((result as ToolCallResult).isError, true, "ожидалась ошибка");
  const parsed = JSON.parse((result as ToolCallResult).content?.[0]?.text ?? "{}") as { code?: string };
  return parsed.code ?? "";
}

test("render_3d: инструмент зарегистрирован, схема принимает пресеты", async () => {
  const client = await start("pro");
  try {
    const { tools } = await client.listTools();
    const tool = tools.find((t) => t.name === "render_3d");
    assert.ok(tool, "render_3d не зарегистрирован");
    assert.match(tool!.description ?? "", /PRO/);
    assert.match(tool!.description ?? "", /RENDER_3D_EMPTY/);
    const schema = tool!.inputSchema as { properties?: Record<string, unknown> };
    assert.ok(schema.properties?.["preset"], "нет параметра preset");
    assert.ok(schema.properties?.["room"], "нет параметра room");
    assert.ok(schema.properties?.["width_px"], "нет параметра width_px");
  } finally {
    await client.close();
  }
});

test("render_3d: бесплатный тариф — NOT_AVAILABLE_ON_TARIFF до браузера", async () => {
  const client = await start("free");
  try {
    const res = await client.callTool({ name: "render_3d", arguments: { preset: "iso" } });
    assert.equal(errCode(res), "NOT_AVAILABLE_ON_TARIFF");
  } finally {
    await client.close();
  }
});

test("render_3d: PRO в офлайн-режиме — AUTH_REQUIRED (нет сайта/браузера), не белый PNG", async () => {
  const client = await start("pro");
  try {
    const res = await client.callTool({ name: "render_3d", arguments: { preset: "top" } });
    assert.equal(errCode(res), "AUTH_REQUIRED");
  } finally {
    await client.close();
  }
});

test("render_3d: room только с preset=room — INVALID_ARGUMENT", async () => {
  const client = await start("pro");
  try {
    const res = await client.callTool({ name: "render_3d", arguments: { preset: "iso", room: "R1" } });
    assert.equal(errCode(res), "INVALID_ARGUMENT");
  } finally {
    await client.close();
  }
});

test("render_3d: мусор в preset отвергается схемой", async () => {
  const client = await start("pro");
  try {
    const res = await client.callTool({ name: "render_3d", arguments: { preset: "bird" } });
    assert.equal((res as ToolCallResult).isError, true);
  } finally {
    await client.close();
  }
});

test("render_3d: image и параметры, dirty как в editor_status, геометрия и save_id остаются серверными", async () => {
  const ctx = await open3dFixture();
  const ws = ctx.workspace();
  const status = projectTools(ctx)["editor_status"]!;
  const render = planTools(ctx, async (_, options) => {
    assert.equal(options.saveId, "4");
    const top = sceneCamera("top", options.rooms).camera.saved!;
    assert.ok(Math.abs(top.position.x - 300) < 0.001 && Math.abs(top.position.y - 1744) < 0.001);
    assert.equal(top.position.z, -90);
    assert.equal(resolveRoom(options.rooms).label, "R1");
    assert.equal(resolveRoom(options.rooms, "R2").room.roomId, "_dvxjh");
    const camera = sceneCamera("room", options.rooms, "_dvxjh");
    assert.equal(camera.room, "R2");
    assert.deepEqual(camera.camera.saved!.position, { x: 355, y: 160, z: -220 });
    assert.deepEqual(camera.camera.saved!.target, { x: 445, y: 120, z: -80 });
    assert.equal(options.widthPx, 1200);
    assert.equal(options.preset, "iso");
    return { png: Buffer.from("iVBORw==", "base64"), widthPx: 1200, heightPx: 650,
      room: null, preset: options.preset, uniqueColors: 5678 };
  })["render_3d"]!;
  for (const dirty of [false, true]) {
    if (dirty) ws.apply("изменить рабочую копию", (copy) => { copy.rooms2 = {}; });
    const before = await status.handler({});
    const res = await render.handler({ width_px: 1200 });
    assert.deepEqual(await status.handler({}), before);
    assert.equal(res.isError, undefined);
    assert.deepEqual(res.content[0], { type: "image", data: "iVBORw==", mimeType: "image/png" });
    const params = JSON.parse((res.content[1] as { text: string }).text);
    assert.equal(params.dirty, JSON.parse((before.content[0] as { text: string }).text).dirty);
    assert.equal(params.dirty, dirty);
    assert.equal(!!params.note, dirty);
    assert.deepEqual([params.width_px, params.height_px, params.preset, params.bytes, params.unique_colors], [1200, 650, "iso", 4, 5678]);
    assert.equal(readFileSync(params.path).toString("base64"), "iVBORw==");
  }
});

async function open3dFixture() {
  const ctx = new ServerContext();
  ctx.session = () => ({ account: true, cookies: [] });
  ctx.authStatus = async () => ({ logged_in: true, tariff: "pro", mode: "account", projects_limit: null, account_email_masked: null });
  const model = JSON.parse(readFileSync(FIXTURE, "utf8")).model;
  ctx.loadPlanModel = async () => ({ object_id: "1", plan_id: "2", save_id: "4", model: { ...model, id: "1", plan_id: "2" }, units: "cm" });
  await ctx.open("1", "2", { anon: false, loaded: { object_id: "1", plan_id: "2", save_id: "4", model, units: "cm" } });
  return ctx;
}

test("518 №6: сохранение без изменения хеша модели не выдаёт старый кадр с dirty=false", async () => {
  const ctx = await open3dFixture();
  const project = ctx.workspace().project!;
  project.dirty = true;
  let revision;
  const render = planTools(ctx, async (_, options) => {
    revision = options.saveId;
    project.saveId = "5";
    project.dirty = false;
    return { png: Buffer.from("iVBORw==", "base64"), widthPx: 1200, heightPx: 650,
      room: null, preset: options.preset, uniqueColors: 5678 };
  })["render_3d"]!;
  assert.equal(errCode(await render.handler({})), "WORKSPACE_GENERATION_CHANGED");
  assert.equal(revision, "4");
});

test("518 №3: одна ревизия и один PNG для разных ракурсов — ошибка", async () => {
  const ctx = await open3dFixture();
  const render = planTools(ctx, async (_, options) => ({
    png: Buffer.from("iVBORw==", "base64"), widthPx: 1200, heightPx: 650,
    room: options.roomRef ?? null, preset: options.preset, uniqueColors: 5678,
  }))["render_3d"]!;
  for (const room of ["R1", "R1"]) assert.equal((await render.handler({ preset: "room", room })).isError, undefined);
  for (const args of [{ preset: "room", room: "R2" }, { preset: "iso" }, { preset: "top" }]) {
    assert.equal(errCode(await render.handler(args)), "EDITOR_INCOMPATIBLE");
  }
  const loaded = { ...await ctx.loadPlanModel(ctx.session(), "1", "2"), save_id: "5" };
  ctx.loadPlanModel = async () => loaded;
  await ctx.open("1", "2", { anon: false, loaded });
  assert.equal((await render.handler({ preset: "iso" })).isError, undefined);
});

test("520 №7: README описывает MainCamera и метки сохранённого плана при dirty", () => {
  const section = readFileSync(join(ROOT, "README.md"), "utf8").split("## Снимок 3D (PRO)")[1]!.split("## ")[0]!;
  assert.doesNotMatch(section, /режиме\s+тура/);
  assert.match(section, /MainCamera/);
  assert.match(section, /dirty[^.]+метки[^.]+model_get/);
  assert.match(section, /только для .*preset.*room/);
});

test("520 №9: внутренняя ошибка 3D не отдаёт клиенту исключение и детали, есть подсказка", async () => {
  const ctx = await open3dFixture();
  const marker = "raw-internal-marker";
  for (const e of [new McpError("INTERNAL", marker, { details: { body: marker } }), new Error(marker)]) {
    const render = planTools(ctx, async () => { throw e; })["render_3d"]!;
    const result = await render.handler({});
    assert.equal(errCode(result), "INTERNAL");
    assert.ok(!JSON.stringify(result).includes(marker));
    assert.ok(JSON.parse((result.content[0] as { text: string }).text).hint);
  }
});

test("522 №2: после кадра проверяются серверная пара и ревизия, затем локальные изменения", async () => {
  const ctx = await open3dFixture();
  const ws = ctx.workspace();
  const original = await ctx.loadPlanModel(ctx.session(), "1", "2");
  let captured = false;
  const render = planTools(ctx, async (_, opts) => {
    captured = true;
    return { png: Buffer.from("frame"), widthPx: 320, heightPx: 64, preset: opts.preset, room: null, uniqueColors: 2000 };
  })["render_3d"]!;
  for (const change of [{ save_id: "5" }, { plan_id: "9" }, { object_id: "9" }, { model: { id: "9" } }, {}]) {
    captured = false;
    let readAfter = false;
    ctx.loadPlanModel = async (_, object, plan) => {
      readAfter = captured && object === "1" && plan === "2";
      if (!Object.keys(change).length) ws.project!.dirty = true;
      return { ...original, ...change };
    };
    const result = await render.handler({});
    assert.equal(errCode(result), Object.keys(change).length ? "RENDER_OUT_OF_SYNC" : "WORKSPACE_GENERATION_CHANGED");
    assert.ok(readAfter);
    assert.ok(result.content.every(c => c.type !== "image"));
  }
});

test("522 №3: сбой force-save после смены saveId исключает камеру по старым комнатам", async () => {
  const ctx = await open3dFixture();
  const ws = ctx.workspace();
  const server = await ctx.loadPlanModel(ctx.session(), "1", "2");
  server.save_id = "5";
  server.model.rooms2 = Object.fromEntries(Object.entries(server.model.rooms2 as object).reverse());
  ws.deps.loadModel = ctx.loadPlanModel = async () => server;
  ws.deps.openEditor = async () => { throw new Error("editor unavailable"); };
  ws.apply("изменить рабочую копию", copy => { copy.rooms2 = {}; });
  await assert.rejects(ws.save({ force: true }), /editor unavailable/);
  assert.equal(ws.project!.saveId, "5");
  let called = false;
  const render = planTools(ctx, async () => { called = true; throw new Error("stale camera"); })["render_3d"]!;
  assert.equal(errCode(await render.handler({ preset: "room", room: "R1" })), "RENDER_OUT_OF_SYNC");
  assert.equal(called, false);
  await ctx.open("1", "2", { anon: false, loaded: server });
  assert.equal(ws.savedRooms()[0]!.roomId, Object.keys(server.model.rooms2 as object)[0]);
});

for (const check of ["проверки тарифа", "контрольного GET"]) {
  test(`530: таймаут ${check} до заголовков и в теле даёт TIMEOUT с одной подсказкой`, async t => {
    const ctx = await open3dFixture();
    if (check === "проверки тарифа") {
      ctx.mode = "account";
      ctx.authStatus = ServerContext.prototype.authStatus;
    }
    let captures = 0;
    ctx.loadPlanModel = ServerContext.prototype.loadPlanModel;
    const render = planTools(ctx, async (_, opts) => {
      captures++;
      return { png: Buffer.from("frame"), widthPx: 320, heightPx: 64, preset: opts.preset, room: null, uniqueColors: 2000 };
    })["render_3d"]!;
    const timeout = () => { throw new DOMException("raw-timeout-marker", "TimeoutError"); };
    let body = false;
    const fetch = t.mock.method(globalThis, "fetch", async () => {
      if (!body) return timeout();
      const response = new Response("", { status: 200 });
      response.text = timeout;
      return response;
    });
    let hint;
    for (body of [false, true]) {
      const result = await render.handler({});
      assert.equal(errCode(result), "TIMEOUT");
      assert.deepEqual(result.content.map(c => c.type), ["text"]);
      const failure = JSON.parse((result.content[0] as { text: string }).text);
      assert.match(failure.hint, /повторите/);
      hint ??= failure.hint;
      assert.equal(failure.hint, hint);
      assert.equal(failure.path, undefined);
      assert.doesNotMatch(JSON.stringify(result), /raw-timeout-marker|object_id=/);
    }
    assert.equal(fetch.mock.callCount(), 2);
    assert.equal(captures, check === "проверки тарифа" ? 0 : 2);
  });
}
