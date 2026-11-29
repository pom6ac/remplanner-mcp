// Модель для аудита из входа MCP-инструмента или .plan (этап 458, ревью №6).
// Сырая модель редактора (см) или конверт {model}; проверяется той же Zod-схемой,
// что и project_import_plan (parseModelImport). Сети и файлов здесь нет.
import { parseModelImport } from "../model/import-schema.ts";
import type { Model } from "../model/types.ts";
import { McpError } from "../errors.ts";

/** Модель из входа: конверт {model} или сама модель, проверка схемой импорта. */
export function auditModelInput(raw: unknown): Model {
  const root = raw !== null && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
  if (!root) throw new McpError("INVALID_ARGUMENT", "аудит: ожидается сырая модель редактора (walls, items; единицы — см)");
  return parseModelImport(root["model"] ?? root) as Model;
}
