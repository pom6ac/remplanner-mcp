import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, relative, resolve, sep } from "node:path";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

// Поставка скила «Нормы и практика проектирования квартиры» через сам MCP-сервер
// (клиент-независимо): каждый файл каталога skills/ репо отдаётся ресурсом
// remplanner://skills/<путь-внутри-skills>, mimeType text/markdown. Чтение только из
// каталога skills/ репо — пути извне (traversal) отвергаются resolveSkillPath.

export const SKILL_URI_SCHEME = "remplanner://skills/";

/** Каталог skills/ репо (src/server → корень репо). */
export const SKILLS_DIR = resolve(join(import.meta.dirname, "..", "..", "skills"));

/** Все .md-файлы каталога skills/ рекурсивно, относительные пути с «/». */
export function listSkillFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir).sort()) {
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) walk(full);
      else if (entry.endsWith(".md")) out.push(relative(SKILLS_DIR, full).split(sep).join("/"));
    }
  };
  walk(SKILLS_DIR);
  return out;
}

/** URI ресурса по пути внутри skills/. */
export function skillUri(relPath: string): string {
  return SKILL_URI_SCHEME + relPath.split(sep).join("/");
}

/**
 * Путь файла по URI ресурса. Читаем только внутри skills/ репо: «..», абсолютные
 * пути и схемы кроме remplanner://skills/ отвергаются (защита от traversal).
 */
export function resolveSkillPath(uri: string): string {
  const rel = uri.startsWith(SKILL_URI_SCHEME) ? uri.slice(SKILL_URI_SCHEME.length) : null;
  if (!rel) {
    throw Object.assign(new Error(`неизвестная схема ресурса: ${uri}`), { code: "INVALID_ARGUMENT" });
  }
  const full = resolve(SKILLS_DIR, rel);
  if (full !== SKILLS_DIR && !full.startsWith(SKILLS_DIR + sep)) {
    throw Object.assign(new Error(`ресурс вне каталога skills/ запрещён: ${uri}`), { code: "INVALID_ARGUMENT" });
  }
  return full;
}

/** Зарегистрировать ресурсы скила и промпт remont-project на сервере. */
export function registerSkillResources(server: McpServer): void {
  for (const relPath of listSkillFiles()) {
    server.registerResource(
      basename(relPath, ".md"),
      skillUri(relPath),
      { mimeType: "text/markdown" },
      async (uri) => {
        const full = resolveSkillPath(uri.href);
        return { contents: [{ uri: uri.href, mimeType: "text/markdown", text: readFileSync(full, "utf8") }] };
      },
    );
  }

  server.registerPrompt(
    "remont-project",
    {
      title: "Проектирование квартиры по нормам",
      description:
        "Подготовить агента к проекту квартиры: прочитать скил «Нормы и практика проектирования квартиры» " +
        "(ресурсы remplanner://skills/remont-normy/…) и порядок проектирования.",
      argsSchema: { goal: z.string().min(1).describe("что проектируем: квартира, комнаты, зоны") },
    },
    ({ goal }) => ({
      messages: [{
        role: "user" as const,
        content: {
          type: "text" as const,
          text:
            `Задача: ${goal}\n\n` +
            "Прочитай скил «Нормы и практика проектирования квартиры» — ресурс " +
            "remplanner://skills/remont-normy/SKILL.md и его references (legal, kitchen, plumbing, " +
            "electrics, heating, finishing) через ресурсы MCP-сервера remplanner.\n" +
            "Дальше веди проект по порядку из скила: 1) исходные данные, перепланировка и её законность, 2) мебель и кухня, " +
            "3) сантехника и вода, 4) электрика, 5) отопление и климат, 6) отделка. " +
            "Нормы инструментами MCP не проверяются (model_validate проверяет только целостность модели) — " +
            "нормы держи в голове из скила. Каждую проверку оценивай по модели статусов скила; лист с открытым " +
            "вопросом безопасности или согласования не выдавай бригаде. Факты конкретной квартиры — в заметках проекта пользователя.",
        },
      }],
    }),
  );
}
