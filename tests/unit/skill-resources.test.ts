// Скил «Нормы и практика проектирования квартиры» поставляется через MCP-сервер:
// listResources/readResources для всех файлов skills/, промпт remont-project,
// отказ от traversal-путей и сторож «каждый файл skills/** отдаётся ресурсом».
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildServer } from "../../src/server.ts";
import { ServerContext } from "../../src/server/context.ts";
import { SKILLS_DIR, listSkillFiles, resolveSkillPath, skillUri } from "../../src/server/resources-skills.ts";

const ROOT = join(import.meta.dirname, "..", "..");
const FIXTURE = join(ROOT, "tests/fixtures/anon-rect-4000x3000.json");

async function start(): Promise<Client> {
  const ctx = new ServerContext({ offlineFixture: FIXTURE });
  const server = buildServer(ctx);
  const client = new Client({ name: "smoke-skills", version: "0.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
  return client;
}

test("skills: listResources — SKILL.md и все references отдаются ресурсами", async () => {
  const client = await start();
  const { resources } = await client.listResources();
  const uris = resources.map((r) => r.uri).sort();
  const expected = listSkillFiles().map(skillUri).sort();
  assert.ok(expected.includes("remplanner://skills/remont-normy/SKILL.md"), "SKILL.md есть в skills/");
  assert.deepEqual(uris, expected);
  assert.ok(resources.every((r) => r.mimeType === "text/markdown"));
  await client.close();
});

test("skills: readResource — SKILL.md с фронтматтером и references с содержимым", async () => {
  const client = await start();
  const skill = await client.readResource({ uri: "remplanner://skills/remont-normy/SKILL.md" });
  const text = (skill.contents[0] as { text: string }).text;
  assert.equal((skill.contents[0] as { mimeType?: string }).mimeType, "text/markdown");
  assert.match(text, /^---\nname: remont-normy\n/);
  assert.match(text, /# Нормы и практика проектирования квартиры/);
  assert.match(text, /## Как применять с remplanner MCP/);
  assert.doesNotMatch(text, /kvartira-remont/, "привязки к perassist-скилам убраны");

  for (const ref of ["legal", "kitchen", "plumbing", "electrics", "heating", "finishing"]) {
    const res = await client.readResource({ uri: `remplanner://skills/remont-normy/references/${ref}.md` });
    const t = (res.contents[0] as { text: string }).text;
    assert.ok(t.startsWith("# "), `${ref}.md читается и начинается с заголовка`);
  }
  await client.close();
});

test("skills: промпт remont-project — указание прочитать скил и порядок проектирования", async () => {
  const client = await start();
  const { prompts } = await client.listPrompts();
  const names = prompts.map((p) => p.name);
  assert.deepEqual(names, ["remont-project"]);

  const res = await client.getPrompt({ name: "remont-project", arguments: { goal: "кухня 9 м² с ПММ" } });
  const text = (res.messages[0]!.content as { type: string; text: string }).text;
  assert.equal(res.messages[0]!.role, "user");
  assert.match(text, /кухня 9 м² с ПММ/);
  assert.match(text, /remplanner:\/\/skills\/remont-normy\/SKILL\.md/);
  assert.match(text, /перепланировка/);
  await client.close();
});

test("skills: traversal-отказ — пути вне skills/ не читаются", async () => {
  assert.throws(() => resolveSkillPath("remplanner://skills/remont-normy/../../../.env"), /вне каталога skills/);
  assert.throws(() => resolveSkillPath("remplanner://skills//etc/passwd"), /вне каталога skills/);
  assert.throws(() => resolveSkillPath("file:///Users/rvinogradov/.remplanner-mcp/state.json"), /неизвестная схема/);
  assert.throws(() => resolveSkillPath("remplanner://skills/remont-normy/../../package.json"), /вне каталога skills/);

  const client = await start();
  await assert.rejects(
    () => client.readResource({ uri: "remplanner://skills/remont-normy/../../../.env" }),
    (e: Error) => /not found|Неизвестный|Unknown|вне каталога/i.test(e.message),
  );
  await client.close();
});

test("skills: сторож — каждый файл skills/** отдаётся ресурсом", async () => {
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir).sort()) {
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) walk(full);
      else files.push(full);
    }
  };
  walk(SKILLS_DIR);
  assert.ok(files.length >= 7, `в skills/ есть файлы (${files.length})`);

  const client = await start();
  const { resources } = await client.listResources();
  const uris = new Set(resources.map((r) => r.uri));
  for (const full of files) {
    const rel = full.slice(SKILLS_DIR.length + 1);
    assert.ok(uris.has(skillUri(rel)), `файл skills/${rel} отдаётся ресурсом`);
    const res = await client.readResource({ uri: skillUri(rel) });
    const text = (res.contents[0] as { text: string }).text;
    assert.ok(text.length > 100, `skills/${rel} непустой`);
    // ПДн-сторож: в скиле не должно быть путей за пределами репо и адресов/ID проектов
    assert.doesNotMatch(text, /\/Users\//, `skills/${rel} без локальных путей`);
    assert.doesNotMatch(text, /perassist/i, `skills/${rel} без привязок к perassist`);
  }
  await client.close();
});
