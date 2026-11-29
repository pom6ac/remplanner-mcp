// Проверка комплектности готового PDF-альбома (этап 470, P2). Входы и выходы.
//
// Инструмент album_check читает ГОТОВЫЙ PDF-файл (путь — только внутри каталога
// экспорта MCP, src/paths-root.ts) и сырую модель редактора (см). Он проверяет
// файл, а не наличие кнопки экспорта: состав листов по заголовкам страниц против
// чек-листа применимости, построенного по модели; обязательные атрибуты листов
// (штамп/номер, легенда, размеры); отдельным списком — разделы, которых в альбоме
// remplanner нет вовсе (узлы, спецификации, открытые вопросы, ревизия комплекта,
// контрольный обмер и приёмка скрытых работ) — status unknown, «дополнить
// вручную», без генерации. Модель статусов — скил remont-normy (SKILL_STATUS из
// src/audit/types.ts). Ничего не пишет: ни на сайт, ни в файлы.
import type { AuditStatus } from "../audit/types.ts";

/** Применимость листа по модели: есть сущности вида листа / нет / по компактной модели не видно. */
export type SheetApplicability = "yes" | "no" | "unknown";

/** Строка чек-листа листов. */
export type SheetRow = {
  /** Ключ листа $Printer (a, b, c, …, projections) или custom:<site_id>. */
  key: string;
  /** Название листа в альбоме (как печатается в штампе). */
  title: string;
  applicable: SheetApplicability;
  /** Почему такая применимость: счётчики сущностей модели. */
  basis: string;
  /** Лист найден по заголовкам страниц; null — заголовки страниц не читаются. */
  present: boolean | null;
  /** Страницы (с 1), отнесённые к листу. */
  pages: number[];
  status: AuditStatus;
  /** Критерий статуса (текстом, без единиц геометрии). */
  criterion: string;
  explanation: string;
};

/** Строка проверки атрибутов страницы/листа. */
export type AttributeRow = {
  /** Страница (с 1). */
  page: number | null;
  /** Заголовок листа, если определён. */
  sheet: string | null;
  check: string;
  status: AuditStatus;
  /** Факт из файла (найденный штамп, число кусков текста и т. п.), null — нет факта. */
  fact: string | null;
  criterion: string;
  explanation: string;
  /** Что сделать, чтобы закрыть unknown/conflict. */
  needs: string[];
};

/** Раздел, которого в альбоме remplanner нет вовсе — только «дополнить вручную». */
export type ManualRow = {
  check: string;
  status: "unknown";
  /** Что найдено текстовым сканом альбома по ключевым словам (информативно). */
  fact: string | null;
  explanation: string;
  needs: string[];
};

/** Ревизия страницы файла. */
export type PageRevision = {
  page: number;
  kind: "sheet" | "cover" | "unknown";
  /** Заголовок листа (кусок текста, по которому отнесён), null — не определён. */
  title: string | null;
  /** Номер из штампа «Лист N», null — не найден. */
  sheet_number: number | null;
  /** Число текстовых кусков страницы (0 — текст не извлечён). */
  text_pieces: number;
};

/** Ревизия файла. */
export type FileRevision = {
  /** Путь, как задан вызывающим (в MCP — относительно exports). */
  path: string;
  sha256: string;
  size_bytes: number;
  /** Время изменения файла, ISO 8601. */
  modified_at: string;
  /** Версия PDF из заголовка. */
  pdf_version: string;
  pages: number;
};

export type AlbumCheckReport = {
  read_only: true;
  file: FileRevision;
  /** База чек-листа применимости: счётчики сущностей компактной модели. */
  model_basis: Record<string, number>;
  sheets: SheetRow[];
  attributes: AttributeRow[];
  manual: ManualRow[];
  pages: PageRevision[];
};

/** Ревизия файла до разбора PDF: версия и число страниц добавляются разбором. */
export type FileRevisionBase = Omit<FileRevision, "pdf_version" | "pages">;

export const STATUS_LABEL: Record<AuditStatus, string> = {
  pass: "pass (нужен и есть)",
  conflict: "conflict (нужен и нет)",
  unknown: "unknown (нет данных)",
  not_applicable: "not_applicable (не нужен)",
};
