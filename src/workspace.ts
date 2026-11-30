import { lstatSync } from "node:fs";
import { basename, join } from "node:path";
import { BACKUPS_DIR, shieldApplyEnabled } from "./config.ts";
import { ensurePrivateDir, writePrivateFile } from "./fs-safe.ts";
import { McpError, maskSecrets } from "./errors.ts";
import type { SessionState } from "./session.ts";
import type { LoadedModel } from "./api.ts";
import type { NormalizeResult, EditorSaveResult, RenderOptions, CompatInfo, EditorRoom } from "./editor/adapter.ts";
import type { Model, Point } from "./model/types.ts";
import { MODEL_ENTITY_COLLECTIONS, PUBLIC_COLLECTION_KEYS } from "./model/collections.ts";
import { modelCounts, modelIsContentEmpty, modelHash, toModel, type ModelCounts } from "./model/canonical.ts";
import { assertModelSafeForEditor, findUnsafeEditorStrings, type UnsafeStringHit } from "./model/strings.ts";
import { runSave, type SaveHost, type SaveOutcome } from "./save/orchestration.ts";
import { isPageDirty } from "./export.ts";
// Этап 486: мастера автопостроения (вода, щиток) — чистые функции и типы результатов.
import {
  SHIELD_DIALOG_DEFAULTS,
  assertRoomsExist,
  resolveShieldPair,
  shieldContent,
  shieldContentSummary,
  shieldIsEmpty,
  shieldModuleIds,
  waterDiff,
  waterOutOfScope,
  wizardPreviewToken,
  type ShieldAutoBuildResult,
  type WaterAutoBuildResult,
} from "./wizards.ts";
import { replaceEntityCollections } from "./model/collections.ts";

// Канонические помощники переехали в src/model/canonical.ts, тип SaveOutcome —
// в src/save/orchestration.ts (C2); реэкспорт — чтобы импорты из workspace.ts
// не менялись.
export { modelCounts, modelIsContentEmpty };
export type { ModelCounts, SaveOutcome };
import type { RoomPolygon } from "./model/items.ts";
import { roomPolygons } from "./model/items.ts";
import { prepareForRestore, findUnattachedEnds, expectedDanglingEndPoints, unmatchedDanglingEnds, wallAxisSegments, wallAxisSetsEqual, wallAxisCoverageCm, assertNoNewWarmFloorCrossing, type DanglingEnd } from "./model/walls.ts";
import { dist } from "./model/geometry.ts";
import { renderPlanToFile, type RenderedPlan, type RenderRevision } from "./render.ts";
import { finishCompare, finishLossHint, matchRoomsByContour, roomHeirs } from "./model/finish.ts";
import { prsFiguresAffectedByWalls, prsLayoutTarget, applyPrsLayout, prsLayoutLines, hasRealPrsLayout, type PrsLayoutRaw, type PrsLayoutResult } from "./model/projections.ts";
import { prsSettingsResetWarnings } from "./verify/projections.ts";
import { zoneDelimiterCompare, roomsWithChangedZoneCDividers, resurrectedZoneCDividers } from "./model/zone.ts";
import { ceilingRigelCompare } from "./model/ceiling-rigels.ts";
import { warmWallsCompare } from "./verify/warmwall.ts";
import { demolitionMismatches } from "./model/demolition.ts";
import { roomsSaveCompare, roomsChangePolicy, zoneAffectedRoomIds, type RoomsChangePolicy } from "./model/rooms-save.ts";
import { dimsMismatches } from "./model/dims.ts";
import { elecLinkHolders } from "./model/electric2.ts";
import {
  cableConnectionMismatches,
  elecCableConnectionMismatches,
  checkBordersAfterNormalize,
  checkLevelHolesAfterNormalize,
  climateGraphMismatches,
  gasLineGraphMismatches,
  missingIds,
  pipeConnectionMismatches,
  shieldMismatches,
  socketGroupSubsUserMismatches,
  stripVertexIdRoom,
  WATER_PIPE_TYPES,
  type CableLinkItem,
  type CableLinkLines,
  type ElecLinkItem,
  type ElecCableColl,
  type GasLineSig,
  type PipeLinkItem,
  type SubsItemSig,
} from "./verify/index.ts";

// T17: рабочее пространство — открытые проекты, каноническая модель (GET), история
// undo/redo (до 50), dirty, save_id, снимок в backups/ перед сохранением, SAVE_CONFLICT.

/**
 * Публичная метка висячего конца: стена как в model_get (W<n>) и конец start/end,
 * не внутренние p1/p2 (ревью 144 M2). wallIndex — порядок стен, по которому model_get
 * нумерует метки: для намеренных концов — norm.walls (каноническая модель после
 * применения), для оторванных — рабочая модель до мутации (мутация откатывается).
 */
function danglingEndLabel(wallIndex: Map<string, number>, d: DanglingEnd): string {
  const n = wallIndex.get(d.wallId);
  const wall = n !== undefined ? `W${n + 1}` : d.wallId;
  return `${wall}.${d.node === "p1" ? "start" : "end"} (${Math.round(d.point.x * 10)}; ${Math.round(d.point.y * 10)})`;
}

/** Первые 5 концов, дальше «и ещё N» (ревью 144 M2). */
function endsPreview(labels: string[]): string {
  const shown = labels.slice(0, 5).join(", ");
  return labels.length > 5 ? `${shown}, и ещё ${labels.length - 5}` : shown;
}

/**
 * Метка стены кандидата для оторванного нормализатором конца (ревью 144 M1/M2):
 * конец смещён от соединённого положения в clone — берём ближайший конец стены
 * кандидата; мутация откатывается, поэтому model_get покажет стены рабочей
 * модели (кандидата), а идентификаторы norm стен редактор мог перенумеровать.
 */
function cloneWallLabel(cloneWalls: ReadonlyArray<{ id: string; p1: Point; p2: Point }>, d: DanglingEnd): string {
  let best = "";
  let bestDist = Infinity;
  cloneWalls.forEach((w, i) => {
    for (const p of [w.p1, w.p2] as const) {
      const dd = dist(p, d.point);
      if (dd < bestDist) {
        bestDist = dd;
        best = `W${i + 1}`;
      }
    }
  });
  return best;
}


/** Подмножество EditorHandle, нужное workspace (структурно совместимо с EditorHandle). */
export type EditorLike = {
  objectId: string;
  planId: string;
  normalize(model: Record<string, unknown>, waitMs?: number, opts?: { suppressCookiePlan?: boolean }): Promise<NormalizeResult>;
  save(timeoutMs?: number): Promise<EditorSaveResult>;
  renderPng(options?: RenderOptions): Promise<Buffer>;
  /** Раскладка развёрток комнаты (этап 406); у старых моков может отсутствовать. */
  prsLayout?(model: Record<string, unknown>, roomId: string): Promise<PrsLayoutRaw>;
  /** Мастер воды (этап 486); у старых моков отсутствует. */
  waterAutoBuild?(opts: { nodes: boolean; pipes: boolean }): Promise<import("./editor/adapter.ts").WaterAutoBuildRaw>;
  /** Мастер щитка (этап 486); у старых моков отсутствует. */
  shieldAutoBuild?(opts: import("./editor/adapter.ts").ShieldAutoBuildOpts): Promise<import("./editor/adapter.ts").ShieldAutoBuildRaw>;
  compatInfo(): Promise<CompatInfo>;
  close(): Promise<void>;
};

/** Сетевые зависимости workspace — вводятся снаружи (юнит-тесты подставляют моки). */
export type WorkspaceDeps = {
  session: SessionState;
  loadModel(session: SessionState, objectId: string, planId: string): Promise<LoadedModel>;
  openEditor(session: SessionState, objectId: string, planId: string, options?: { anonymous?: boolean }): Promise<EditorLike>;
};

export type OpenProject = {
  objectId: string;
  planId: string;
  saveId: string;
  dirty: boolean;
  openedAt: string;
  /** Анонимный проект: редактору отдаётся сессия без аккаунтных cookies (инцидент 2026-11-15). */
  anon: boolean;
};

export type HistorySnapshot = { label: string; at: string };

export const MAX_HISTORY = 50;

/** Результат мутации стен: полезное значение + предупреждения (офлайн-режим). */
export type WallMutation<T> = { result: T; warnings: string[] };

/**
 * Счётчики объектов модели. Специальные ключи: walls (число стен) и openings
 * (число проёмов в стенах); остальные — по общему реестру коллекций
 * MODEL_ENTITY_COLLECTIONS (C1, аудит 65) под публичными ключами
 * PUBLIC_COLLECTION_KEYS (как в compact model_get; газовые линии — gas_lines),
 * чтобы новая сущность не выпадала из счётчиков (раньше вручную отставали
 * cables/rulers/comments).
 */
/** Счётчики ошибок редактора (copy("server").errors) — рост → INVALID_GEOMETRY (§12.4). */
function errorGrowth(before: Record<string, number> | null | undefined, after: Record<string, number> | null | undefined): string[] {
  if (!before || !after) return [];
  const grown: string[] = [];
  for (const [k, v] of Object.entries(after)) {
    if ((before[k] ?? 0) < v) grown.push(`${k}: ${before[k] ?? 0}→${v}`);
  }
  return grown;
}

/** Есть ли в сыром JSON модели непустые объекты/массивы вне корня (ревью v0.1.1 №2):
 *  при пустой разобранной модели это признак необработанных сущностей. */
function rawJsonHasEntities(value: unknown, depth = 0): boolean {
  if (Array.isArray(value)) return value.length > 0;
  if (value !== null && typeof value === "object") {
    if (depth > 0 && Object.keys(value).length > 0) return true;
    return Object.values(value as Record<string, unknown>).some((v) => rawJsonHasEntities(v, depth + 1));
  }
  return false;
}

/** Короткий код листа в модели (item.plan) → код листа в навигации редактора (features §2). */
const SHEET_CODE_BY_PLAN: Record<string, string> = {
  a: "init",
  b: "break_walls",
  c: "create_walls",
  rooms: "rooms",
  furniture: "furniture",
  santeh: "santeh",
};

/** id предметов, которые должны быть видны на листе sheet (ревью v0.1.1 №3):
 *  слой предмета задаётся item.plan; предметы других листов на sheet скрыты. */
export function itemIdsForSheet(model: Model, sheet: string): string[] {
  return Object.entries(model.items ?? {})
    .filter(([, it]) => (SHEET_CODE_BY_PLAN[Object.keys(it.plan ?? {})[0] ?? ""] ?? null) === sheet)
    .map(([key, it]) => it.id ?? key);
}

export class Workspace {
  readonly deps: WorkspaceDeps;
  project: OpenProject | null = null;
  private modelInternal: Model | null = null;
  /** Снимки истории: JSON-строки модели; historyIndex указывает на текущее состояние. */
  private snapshots: { json: string; label: string; at: number }[] = [];
  private historyIndex = -1;
  private editorInternal: EditorLike | null = null;
  /** Комнаты последней нормализации (кеш workspace, design §12.5): выручает, когда в
   *  канонической копии rooms2 ещё нет (офлайн-режим, пустой проект до нормализации). */
  private roomsCache: EditorRoom[] = [];
  /** Офлайн-режим: стены меняются без нормализации (REMPLANNER_OFFLINE_FIXTURE). */
  offline = false;
  /** Базовые счётчики ошибок редактора для проверки роста (§12.4). */
  private lastErrors: Record<string, number> | null = null;
  /** Проект открыт с пустой моделью (дефект 3, отчёт 11) — сохранение под защитой. */
  private openedEmpty = false;
  /** major 376 №3: опасные строки модели, найденные при открытии (см. open). */
  private unsafeEditorStrings: UnsafeStringHit[] = [];
  /** База сверки комнат (этап 128, ревью 127 R1/R2/R4): модель с сервера / после
   *  последнего успешного save. Комнаты в normalize сравниваются с ней, а не с
   *  локальной моделью после операции; изменённые пользователем стены = разница
   *  «база → рабочая копия». С ревью 319 №1 — и снимок zone_c-делителей: комнаты
   *  с изменённым набором делителей считаются от той же базы. */
  private roomSaveBase: { rooms: Record<string, unknown>; walls: Record<string, { p1: Point; p2: Point; depth?: number }>; zoneDelimiters: Record<string, unknown> } | null = null;
  /** Комнаты с правками пользовательских полей через MCP (room_set_name/
   *  room_set_color, этап 347): сверка комнат до записи — от рабочей копии,
   *  а не от базы, где правки ещё не сохранены. Сырые правки модели мимо
   *  инструментов сюда не попадают. */
  private roomFieldEdited = new Set<string>();
  /** Незакрытый preview двухфазного мастера (этап 488): результат мастера в
   *  странице, токен (хеш модели до + хеш результата), скоуп room_ids. Применяется
   *  только mode:"apply" с этим токеном и неизменённой моделью (STALE_PREVIEW);
   *  любое другое изменение модели через apply делает токен недействительным. */
  private wizardPreview: {
    token: string;
    kind: "water" | "shield";
    baseHash: string;
    roomIds: string[];
    result: Model;
    shield: { key: string; itemId: string; record: Record<string, unknown> } | null;
    built?: { nodes: boolean; pipes: boolean };
    warnings: string[];
  } | null = null;

  /** Отметить комнату с правкой пользовательских полей (этап 347). */
  markRoomFieldEdited(roomId: string): void {
    this.roomFieldEdited.add(roomId);
  }

  /**
   * M2 ревью 348: после замены рабочей копии нормализованной моделью (applyWalls)
   * id комнат меняется редактором ($Restorer.restore_rooms — wall_move/split/merge
   * пересоздают комнаты) — отметки пользовательских правок полей переносятся на
   * id-наследников: точное совпадение контура, иначе классификация roomHeirs
   * kind "same" (та же комната с новой геометрией). При split/merge отметка
   * не переносится: имена комнат при смене топологии объясняются предупреждением
   * room_topology_changed, а не сверкой.
   *
   * M2-R ревью 350: наследники ДОПОЛНЯЮТ набор, а не вытесняют прежние id —
   * undo/redo возвращают модель из снимка (с прежними id), отметки при этом не
   * откатываются, и после «rename → wall_move → undo → save» отметка на
   * прежнем id нужна для сверки с рабочей копией. Ложных совпадений это не
   * даёт: отметка только разрешает сверку с рабочей копией, а id редактора
   * случайны.
   */
  private remapRoomFieldEdited(prevRooms: Record<string, unknown> | undefined, nextRooms: Record<string, unknown> | undefined): void {
    if (this.roomFieldEdited.size === 0) return;
    const next = nextRooms ?? {};
    const { pairs } = matchRoomsByContour(prevRooms, next);
    const heirOf = roomHeirs(prevRooms, next, pairs, "normalize");
    const remapped = new Set(this.roomFieldEdited);
    for (const rid of this.roomFieldEdited) {
      const gid = pairs.get(rid);
      if (gid) { remapped.add(gid); continue; }
      const h = heirOf.get(rid);
      if (h && h.kind === "same") remapped.add(h.key);
    }
    this.roomFieldEdited = remapped;
  }

  /** Комнаты с правками полей (для сверки комнат при save — SaveHost). */
  roomFieldEditedRooms(): Set<string> {
    return this.roomFieldEdited;
  }

  constructor(deps: WorkspaceDeps, options: { offline?: boolean } = {}) {
    this.deps = deps;
    this.offline = options.offline ?? false;
  }

  /** Комнаты, стены и zone_c-делители базы сверки комнат (модель с сервера / после последнего save). */
  private captureRoomBase(): { rooms: Record<string, unknown>; walls: Record<string, { p1: Point; p2: Point; depth?: number }>; zoneDelimiters: Record<string, unknown> } {
    const m = this.modelInternal! as unknown as Record<string, unknown>;
    return {
      rooms: structuredClone(((m["rooms2"] ?? m["rooms1"]) ?? {}) as Record<string, unknown>),
      walls: structuredClone((m["walls"] ?? {}) as Record<string, { p1: Point; p2: Point; depth?: number }>),
      zoneDelimiters: structuredClone((m["zone_delimiters"] ?? {}) as Record<string, unknown>),
    };
  }

  /** Политика локальных изменений стен (ревью 127 R1/R2): база → стены рабочей
   *  копии (или clone после операции пользователя, если передан). */
  private roomChangePolicy(nowWalls?: Record<string, unknown>): RoomsChangePolicy {
    const base = this.roomSaveBase;
    if (!base) return {};
    return roomsChangePolicy(base.rooms, base.walls, (nowWalls ?? (this.modelInternal!.walls ?? {})) as Record<string, { p1?: Point; p2?: Point; depth?: number }>);
  }

  get model(): Model {
    if (!this.modelInternal) {
      throw new McpError("INVALID_ARGUMENT", "проект не открыт — сначала project_open");
    }
    return this.modelInternal;
  }

  get editor(): EditorLike {
    if (!this.editorInternal) {
      throw new McpError("INVALID_ARGUMENT", "редактор не запущен (запускается при сохранении/рендере)");
    }
    return this.editorInternal;
  }

  /** Запущен ли редактор (для инструментов, которым он нужен опционально). */
  editorOrNull(): EditorLike | null {
    return this.editorInternal;
  }

  /** major 376 №3: опасные строки модели, найденные при открытии проекта. */
  get unsafeStrings(): readonly UnsafeStringHit[] {
    return this.unsafeEditorStrings;
  }

  /**
   * Каноническая модель читается по HTTP (GET /setup/api/planner/).
   * opts.anon — анонимный проект: редактор открывается без аккаунтных cookies
   * (инцидент 2026-11-15), его фактические object_id/plan_id принимаются как целевые.
   */
  async open(objectId: string, planId = "1", opts: { anon?: boolean } = {}): Promise<OpenProject> {
    // B3 (аудит 65): id проекта/планировки — только числовые (как отдаёт сайт);
    // нечисловая строка не доходит до HTTP и не попадает в имена бэкап-файлов.
    if (!/^\d+$/.test(objectId)) {
      throw new McpError("INVALID_ARGUMENT", `object_id должен быть числовым id проекта (project_list/project_create), получено: «${objectId.slice(0, 30)}»`);
    }
    if (!/^\d+$/.test(planId)) {
      throw new McpError("INVALID_ARGUMENT", `plan_id должен быть числовым id планировки, получено: «${planId.slice(0, 30)}»`);
    }
    const loaded = await this.deps.loadModel(this.deps.session, objectId, planId);
    this.modelInternal = toModel(structuredClone(loaded.model));
    // Ревью v0.1.1 №2: валидная пустая модель — не потеря данных, новый или очищенный
    // проект должен открываться. MODEL_PARSE_EMPTY — только когда data непустой, разбор
    // дал пустую модель, а в сыром JSON есть объекты (схема не распознана адаптером).
    // Проверка по сырому JSON, не по save_id: save_id > 0 не доказывает наличие объектов.
    if (modelIsContentEmpty(this.modelInternal) && loaded.data_empty === false && rawJsonHasEntities(loaded.model)) {
      this.modelInternal = null;
      throw new McpError("MODEL_PARSE_EMPTY", `сервер вернул модель с данными, но разобранная модель пустая (save_id ${loaded.save_id}) — схема данных не распознана`, {
        hint: "не сохраняйте этот проект: повторите project_open; если повторяется — модель проекта не разобрана адаптером",
        details: { object_id: objectId, plan_id: loaded.plan_id || planId, save_id: loaded.save_id, data_empty: loaded.data_empty ?? null },
      });
    }
    this.openedEmpty = modelIsContentEmpty(this.modelInternal);
    // major 376 №3 (ИБ): уже сохранённые строки, которые редактор вставляет в
    // HTML без экранирования (имена пользовательских листов → innerHTML вкладки,
    // id/after_plan → jQuery-селекторы; подписи изображений с < > &). Редактор
    // в Chromium MCP с такими строками НЕ запускается (fail-closed), ответ
    // project_open предупреждает (warnings у OpenProjectResult в context.open).
    this.unsafeEditorStrings = findUnsafeEditorStrings(this.modelInternal);
    if (this.editorInternal && (this.editorInternal.objectId !== objectId || this.editorInternal.planId !== planId)) {
      await this.editorInternal.close().catch(() => {});
      this.editorInternal = null;
    }
    this.project = {
      objectId,
      planId: loaded.plan_id || planId,
      saveId: loaded.save_id,
      dirty: false,
      openedAt: new Date().toISOString(),
      anon: opts.anon ?? false,
    };
    this.roomSaveBase = this.captureRoomBase();
    this.roomFieldEdited = new Set();
    this.snapshots = [];
    this.historyIndex = -1;
    this.pushSnapshot("open");
    return this.project;
  }

  /**
   * Комнаты: из rooms2 канонической модели, при пустом — из кеша последней
   * нормализации (T27). Полигон в см, площадь по внутренним граням.
   */
  rooms(): RoomPolygon[] {
    const fromModel = roomPolygons(this.model);
    if (fromModel.length > 0) return fromModel;
    return this.roomsCache
      .filter((r) => Array.isArray(r.polygon) && r.polygon.length >= 3)
      .map((r) => ({
        roomId: r.id,
        polygon: r.polygon!,
        areaCm2: (r.area_m2 ?? 0) * 10_000,
        axisAreaCm2: null,
      }));
  }

  private pushSnapshot(label: string): void {
    this.snapshots.splice(this.historyIndex + 1);
    this.snapshots.push({ json: JSON.stringify(this.model), label, at: Date.now() });
    if (this.snapshots.length > MAX_HISTORY) this.snapshots.shift();
    this.historyIndex = this.snapshots.length - 1;
  }

  /**
   * Мутация стен (design §12.5, T28): клон → правило Node → normalize → проверки §12.4
   * (isOverWall, потерянная связь, рост errors) → замена канонической копии.
   * Любая ошибка оставляет рабочую модель нетронутой. Пакет операций (полилиния,
   * комната) нормализуется ОДИН раз. В офлайн-режиме — без нормализации,
   * предупреждение EDITOR_REQUIRED_FOR_ROOMS.
   */
  async applyWalls<T>(label: string, fn: (model: Model) => T): Promise<WallMutation<T>> {
    if (!this.project) throw new McpError("INVALID_ARGUMENT", "проект не открыт — сначала project_open");
    const clone = structuredClone(this.modelInternal!);
    // ревью 108 R10: диагностика несоединённых концов ДО мутации — по рабочей модели
    // (каноническая копия после последней нормализации/загрузки с сервера); отклоняются
    // только НОВЫЕ дефекты соединений, унаследованные штатные операции не блокируют
    const beforeDangling = findUnattachedEnds(Object.values(clone.walls));
    const beforeDanglingKeys = new Set(beforeDangling.map((d) => `${d.wallId}.${d.node}`));
    const result = fn(clone);
    // m1 ревью 136: перегородка (plan:"c"), чья ось проходит через контур тёплого пола,
    // удаляет контур при сохранении (проба p135-n1c, анонимный проект) — осознанный отказ
    // до записи во ВСЕХ путях мутаций (wall_add, walls_add_polyline, room_add_rect/
    // room_add_polygon с plan:"c", wall_move, wall_update): по разнице осей plan:"c"
    // «до → после»; неизменённые перегородки моделей из UI не блокируются
    assertNoNewWarmFloorCrossing(clone, this.modelInternal!.walls);
    const warnings: string[] = [];
    if (this.offline) {
      this.modelInternal = clone;
      warnings.push("EDITOR_REQUIRED_FOR_ROOMS");
    } else {
      const editor = await this.ensureEditor();
      const prepared = structuredClone(clone);
      prepareForRestore(prepared);
      const norm = await editor.normalize(prepared as unknown as Record<string, unknown>);
      // §12.4: наложение стен
      const over = (norm.walls ?? []).filter((w) => w.overWall).map((w) => w.id);
      if (over.length > 0) {
        throw new McpError("INVALID_GEOMETRY", `после нормализации редактор насчитал наложение стен (${over.join(", ")}) — мутация отменена`, {
          details: { over_walls: over },
        });
      }
      // §12.4: свободные концы стен — правило одно: намеренно свободный конец —
      // предупреждение, оторванный нормализатором — отказ.
      // 142: свободные концы — штатная механика редактора (стандарт remplanner,
      // FAQ 2.1: свободностоящие перегородки plan:"c" и стены plan:"a" со свободными
      // концами save сохраняет без потерь и предупреждений). Конец, свободный уже
      // в кандидате (clone до normalize) — пользователь сам нарисовал свободную
      // стену или операция осознанно оставила конец свободным: предупреждение
      // wall_free_ends; помещение из свободной стены не образуется (ограничение
      // редактора, не ошибка). Конец, соединённый в кандидате и оторванный
      // нормализатором (§12.4: «конец, который Node ставил на грань или в узел,
      // остался без связи», баг 111), — дефект: INVALID_GEOMETRY.
      // ревью 110/111 R10: унаследованные концы сопоставляются геометрически
      // (точка конца с допуском, с учётом ожидаемого переноса/разреза/слияния
      // стены операцией — expectedDanglingEndPoints), а не по `wallId.node`:
      // нормализатор редактора может перенумеровывать стены и менять направление
      // оси, ключ наследования — физическое положение конца; сопоставление
      // один-к-одному (ревью 111 R10) — и здесь, и при классификации концов.
      const candidateDangling = findUnattachedEnds(Object.values(clone.walls));
      const danglingAll = findUnattachedEnds(norm.walls ?? []);
      const expectedEnds = expectedDanglingEndPoints(beforeDangling, Object.values(clone.walls));
      const notInherited = unmatchedDanglingEnds(danglingAll, expectedEnds);
      // намеренные свободные концы: после исключения унаследованных совпадают
      // с концами, свободными уже в кандидате (один-к-одному, допуск дрейфа);
      // остальные — оторванные нормализатором соединённые концы
      const broken = unmatchedDanglingEnds(notInherited, candidateDangling.map((d) => d.point));
      const intended = notInherited.filter((d) => !broken.includes(d));
      if (broken.length > 0) {
        const cloneWalls = Object.values(clone.walls);
        const brokenLabels = broken.map((d) => `${cloneWallLabel(cloneWalls, d)}.${d.node === "p1" ? "start" : "end"} (${Math.round(d.point.x * 10)}; ${Math.round(d.point.y * 10)})`);
        throw new McpError(
          "INVALID_GEOMETRY",
          `нормализатор оторвал соединённый конец стены: ${endsPreview(brokenLabels)} — в кандидате конец был соединён, ` +
            `после normalize остался без связи (дефект §12.4) — мутация отменена`,
          { details: { broken_ends: brokenLabels } },
        );
      }
      if (intended.length > 0) {
        const normIndex = new Map((norm.walls ?? []).map((w, i) => [w.id, i]));
        const intendedLabels = intended.map((d) => danglingEndLabel(normIndex, d));
        warnings.push(
          `wall_free_ends: намеренно свободные концы стен, мм: ${endsPreview(intendedLabels)} — ` +
            `редактор допускает свободные концы (штатно), помещение из свободной стены не образуется; ` +
            `унаследованные до операции: ${beforeDanglingKeys.size}`,
        );
      }
      // §12.4: выросли счётчики ошибок редактора
      const grown = errorGrowth(this.lastErrors ?? (this.modelInternal!["errors"] as Record<string, number> | undefined) ?? null, norm.errors ?? null);
      if (grown.length > 0) {
        throw new McpError("INVALID_GEOMETRY", `выросли ошибки редактора: ${grown.join(", ")}`, {
          details: { errors: norm.errors },
        });
      }
      if (norm.errors) this.lastErrors = norm.errors;
      // ревью 43 №1: колонны после нормализации не теряются (сверка идентичностей)
      const wsPillarIds = new Set(Object.keys(this.modelInternal!.pillars ?? {}));
      const normPillarIds = new Set(Object.keys((norm.model as { pillars?: Record<string, unknown> }).pillars ?? {}));
      const lostPillarsNorm = missingIds(wsPillarIds, normPillarIds);
      if (lostPillarsNorm.length > 0) {
        throw new McpError("INVALID_GEOMETRY", `после нормализации редактор потерял колонны (${lostPillarsNorm.join(", ")}) — мутация отменена`, {
          details: { lost_pillars: lostPillarsNorm },
        });
      }
      // этап 47: ригели после нормализации не теряются (сверка идентичностей)
      const wsRigelIds = new Set(Object.keys(this.modelInternal!.rigels ?? {}));
      const normRigelIds = new Set(Object.keys((norm.model as { rigels?: Record<string, unknown> }).rigels ?? {}));
      const lostRigelsNorm = missingIds(wsRigelIds, normRigelIds);
      if (lostRigelsNorm.length > 0) {
        throw new McpError("INVALID_GEOMETRY", `после нормализации редактор потерял ригели (${lostRigelsNorm.join(", ")}) — мутация отменена`, {
          details: { lost_rigels: lostRigelsNorm },
        });
      }
      // этап 57: газовые линии после нормализации не теряются (сверка идентичностей);
      // ревью 59 №1: кроме идентичностей сверяется семантический граф (узлы, тип,
      // рёбра matrix, длина) — normalizer, обнуливший рёбра, не проходит молча
      const wsGasIds = new Set(Object.keys(this.modelInternal!.pipes_gas ?? {}));
      const normGas = (norm.model as { pipes_gas?: Record<string, unknown> }).pipes_gas ?? {};
      const normGasIds = new Set(Object.keys(normGas));
      const lostGasNorm = missingIds(wsGasIds, normGasIds);
      const gasGraphNorm = gasLineGraphMismatches(
        structuredClone(this.modelInternal!.pipes_gas ?? {}) as Record<string, GasLineSig>,
        normGas,
      );
      if (lostGasNorm.length > 0 || gasGraphNorm.length > 0) {
        throw new McpError("INVALID_GEOMETRY", `после нормализации редактор потерял или изменил газовые линии — мутация отменена`, {
          details: { lost_gas_lines: lostGasNorm, gas_line_mismatches: gasGraphNorm },
        });
      }
      // этап 78: трубы водоснабжения после нормализации не теряются (сверка семантики
      // графа; точки вершин-предметов — мягко: редактор пересчитывает подключение)
      const wsPipeIds = new Set(Object.keys(this.modelInternal!.pipes ?? {}));
      const normPipes = (norm.model as { pipes?: Record<string, unknown> }).pipes ?? {};
      const normPipeIds = new Set(Object.keys(normPipes));
      const lostPipesNorm = missingIds(wsPipeIds, normPipeIds);
      const pipesGraphNorm = gasLineGraphMismatches(
        structuredClone(this.modelInternal!.pipes ?? {}) as Record<string, GasLineSig>,
        normPipes,
        "труба",
        true,
        structuredClone(this.modelInternal!.items ?? {}) as Record<string, { pc?: Point; width?: number; height?: number; angle?: number }>,
      );
      // ревью 79 №5: подключения труба↔предмет сверяются в обе стороны и при нормализации
      // (только водные ключи — климат сверяет climateGraphMismatches, ревью 124 R2)
      const pipeConnNorm = pipeConnectionMismatches(
        structuredClone(this.modelInternal!.pipes ?? {}) as Record<string, GasLineSig>,
        this.modelInternal!.items as Record<string, PipeLinkItem>,
        normPipes as Record<string, GasLineSig>,
        (norm.model as { items?: Record<string, PipeLinkItem> }).items ?? {},
        { onlyTypes: WATER_PIPE_TYPES },
      );
      if (lostPipesNorm.length > 0 || pipesGraphNorm.length > 0 || pipeConnNorm.length > 0) {
        throw new McpError("INVALID_GEOMETRY", `после нормализации редактор потерял или изменил трубы водоснабжения — мутация отменена`, {
          details: { lost_pipes: lostPipesNorm, pipe_mismatches: pipesGraphNorm, pipe_connection_mismatches: pipeConnNorm },
        });
      }
      // этап 64: границы террас/участка и проёмы в полу после нормализации не теряются
      const lostBorders = checkBordersAfterNormalize(this.modelInternal!, norm.model as Model);
      if (lostBorders.length > 0) {
        throw new McpError("INVALID_GEOMETRY", `после нормализации редактор потерял или изменил границы террас/участка — мутация отменена`, {
          details: { border_mismatches: lostBorders },
        });
      }
      const lostHoles = checkLevelHolesAfterNormalize(this.modelInternal!, norm.model as Model);
      if (lostHoles.length > 0) {
        // эталон 328 (live): стена/мутация, после которой редактор молча теряет
        // проём (например, новая стена прошла через проём потолка), — отказ ДО
        // записи с выходом: сначала удалите или перенесите проём. Вид проёма в
        // тексте — по потерянным/расходящимся записям (ревью 329 №10), не по всем
        // проёмам модели.
        const kinds = new Set(
          lostHoles
            .map((m) => /проём в (полу|потолке)/.exec(m)?.[1])
            .filter((k): k is string => k !== undefined),
        );
        const where = kinds.size === 1 ? [...kinds][0]! : "полу/потолке";
        throw new McpError("INVALID_GEOMETRY", `после нормализации редактор потерял или изменил проём(ы) в ${where} — мутация отменена; удалите или перенесите затронутый проём и повторите операцию`, {
          details: { level_hole_mismatches: lostHoles },
        });
      }
      // этап 84: световые линии листа «Освещение» после нормализации не теряются и
      // не искажаются (семантическая сверка графа — общий слой газовых графов)
      const lightCollections: [keyof Model, string, string][] = [
        ["led_strips", "led_strips", "светодиодная лента"],
        ["stripes_light", "stripes_light", "трековая шина"],
        ["line_strips", "line_strips", "линейный свет"],
      ];
      for (const [key, _coll, label] of lightCollections) {
        const wsLines = stripVertexIdRoom(structuredClone((this.modelInternal![key] ?? {}) as Record<string, GasLineSig>)) as Record<string, GasLineSig>;
        const normLines = ((norm.model as Record<string, unknown>)[key as string] ?? {}) as Record<string, unknown>;
        const lostLines = missingIds(new Set(Object.keys(wsLines)), new Set(Object.keys(normLines)));
        const graphNorm = gasLineGraphMismatches(structuredClone(wsLines), normLines, label);
        if (lostLines.length > 0 || graphNorm.length > 0) {
          throw new McpError("INVALID_GEOMETRY", `после нормализации редактор потерял или изменил световые линии (${label}) — мутация отменена`, {
            details: { [`lost_${key}`]: lostLines, [`${key}_mismatches`]: graphNorm },
          });
        }
      }
      // этап 88: связи «выключатель → светильник» после нормализации не теряются
      // и не искажаются (граф + обе стороны обратных ссылок)
      const wsCables = stripVertexIdRoom(structuredClone((this.modelInternal!.cables ?? {}) as Record<string, GasLineSig>)) as Record<string, GasLineSig>;
      const normCables = ((norm.model as Record<string, unknown>).cables ?? {}) as Record<string, unknown>;
      const lostCablesNorm = missingIds(new Set(Object.keys(wsCables)), new Set(Object.keys(normCables)));
      const cablesGraphNorm = gasLineGraphMismatches(structuredClone(wsCables), normCables, "связь выключатель → светильник");
      const wsLinesNorm: CableLinkLines = {
        led_strips: (this.modelInternal!.led_strips ?? {}) as Record<string, unknown>,
        stripes_light: (this.modelInternal!.stripes_light ?? {}) as Record<string, unknown>,
        line_strips: (this.modelInternal!.line_strips ?? {}) as Record<string, unknown>,
      };
      const normLinesNorm: CableLinkLines = {
        led_strips: ((norm.model as Record<string, unknown>).led_strips ?? {}) as Record<string, unknown>,
        stripes_light: ((norm.model as Record<string, unknown>).stripes_light ?? {}) as Record<string, unknown>,
        line_strips: ((norm.model as Record<string, unknown>).line_strips ?? {}) as Record<string, unknown>,
      };
      const cablesConnNorm = cableConnectionMismatches(
        (this.modelInternal!.cables ?? {}) as Record<string, GasLineSig>,
        (this.modelInternal!.items ?? {}) as Record<string, CableLinkItem>,
        normCables as Record<string, GasLineSig>,
        (norm.model as { items?: Record<string, CableLinkItem> }).items ?? {},
        wsLinesNorm,
        normLinesNorm,
      );
      // часть 2: кабели-проводка (cables_socket/warm_floor/conditioner) после нормализации
      // не теряются и не искажаются (граф + обе стороны обратных ссылок); длина —
      // производная (опуски редактора), вершины-предметы — точки по правилу 7 см
      const elecCollKeys = ["cables_socket", "cables_warm_floor", "cables_conditioner"] as const;
      for (const coll of elecCollKeys) {
        const wsElec = stripVertexIdRoom(structuredClone((this.modelInternal![coll] ?? {}) as Record<string, GasLineSig>)) as Record<string, GasLineSig>;
        const normElec = ((norm.model as Record<string, unknown>)[coll] ?? {}) as Record<string, unknown>;
        const lostElec = missingIds(new Set(Object.keys(wsElec)), new Set(Object.keys(normElec)));
        const elecGraphNorm = gasLineGraphMismatches(structuredClone(wsElec), normElec, "кабель-проводка", false, undefined, { skipLength: true });
        const elecAll = (src: Model): Partial<Record<ElecCableColl, Record<string, GasLineSig>>> => ({
          cables_socket: structuredClone((src.cables_socket ?? {}) as Record<string, GasLineSig>),
          cables_warm_floor: structuredClone((src.cables_warm_floor ?? {}) as Record<string, GasLineSig>),
          cables_conditioner: structuredClone((src.cables_conditioner ?? {}) as Record<string, GasLineSig>),
        });
        // климат ч.3: держатели ссылок включают контуры тёплого пола
        // (props.cables_warm_floor) — иначе кабель-контур сверяется только в одну сторону
        const elecConnNorm = elecCableConnectionMismatches(
          elecAll(this.modelInternal!),
          elecLinkHolders(this.modelInternal!),
          elecAll(norm.model as Model),
          elecLinkHolders(norm.model as Model),
          coll, // ревью 241 №6: только текущая коллекция — без дублей под чужими ключами
        );
        if (lostElec.length > 0 || elecGraphNorm.length > 0 || elecConnNorm.length > 0) {
          throw new McpError("INVALID_GEOMETRY", `после нормализации редактор потерял или изменил кабели-проводку (${coll}) — мутация отменена`, {
            details: { [`lost_${coll}`]: lostElec, [`${coll}_mismatches`]: elecGraphNorm, [`${coll}_connection_mismatches`]: elecConnNorm },
          });
        }
      }
      // ревью 90 R1, 92 R1a: состав и пользовательские свойства под-розеток
      // сверяются при нормализации независимо от связей; производная геометрия
      // (center/real_center/vd) не сверяется — редактор легитимно пересчитывает её
      const subsNorm = socketGroupSubsUserMismatches(
        this.modelInternal!.items as Record<string, SubsItemSig>,
        (norm.model as { items?: Record<string, unknown> }).items ?? {},
      );
      // этап 94, ревью 95/98: отделка (пол/потолок/стены по комнатам) после нормализации
      // не теряется; сопоставление комнат по геометрии (id комнат редактор может
      // пересоздать), проёмы стен — для объяснимых разрывов отделки сторон.
      // Режим normalize: топологические правила — по эталонам редактора 98
      // (split — все части наследуют пол/потолок; merge — покрытие одного из источников);
      // отделка сторон при merge не сверяется — предупреждение finish_topology_changed.
      const finishNorm = finishCompare(
        (this.modelInternal!["rooms2"] ?? this.modelInternal!["rooms1"]) as Record<string, unknown> | undefined,
        ((norm.model as Record<string, unknown>)["rooms2"] ?? (norm.model as Record<string, unknown>)["rooms1"]) as Record<string, unknown> | undefined,
        this.modelInternal!["walls"] as Record<string, unknown> | undefined,
        (norm.model as Record<string, unknown>)["walls"] as Record<string, unknown> | undefined,
        "normalize",
      );
      // этап 122: контуры тёплого пола и трубы климата после нормализации не теряются
      // (общий слой графов — семантическая сверка; у контуров — polygon/кольцо/площадь;
      // ревью 124 R1/R2: привязка к комнатам по геометрии, обратные ссылки на трубы климата)
      const climateNorm = climateGraphMismatches(this.modelInternal!, norm.model as Record<string, unknown>, {
        mode: "normalize",
        roomsExpected: (this.modelInternal!["rooms2"] ?? this.modelInternal!["rooms1"]) as Record<string, unknown> | undefined,
        roomsGot: ((norm.model as Record<string, unknown>)["rooms2"] ?? (norm.model as Record<string, unknown>)["rooms1"]) as Record<string, unknown> | undefined,
        itemsExpected: this.modelInternal!.items as unknown as Record<string, PipeLinkItem>,
        itemsGot: (norm.model as { items?: Record<string, PipeLinkItem> }).items ?? {},
      });
      warnings.push(...finishNorm.warnings);
      // ревью 139 m2: сбой пересчёта комнат в normalize не откатывается молча —
      // диагностическое предупреждение в результате мутации (код без данных пользователя)
      if (norm.roomsRebuild && norm.roomsRebuild !== "ok") {
        warnings.push(maskSecrets(`rooms_recalc_failed: ${norm.roomsRebuild}`));
      }
      // этап 103: флаги демонтажа (demount, p1/p2.demount, sectors, holes[].demount)
      // после нормализации не теряются; id секторов редактор может пересоздать —
      // участки сверяются по геометрии (демонтажу, а не id).
      // Ревью 105 R1: сверка идёт с кандидатом (клоном ПОСЛЕ операции), а не с исходной
      // моделью — намеренное добавление/снятие демонтажа не «потеря данных».
      const demolitionNorm = demolitionMismatches(
        clone.walls as Record<string, never>,
        (norm.model as Record<string, unknown>)["walls"] as Record<string, never>,
      );
      // этап 113: размеры и комментарии после нормализации не теряются и не искажаются
      const dimsNorm = dimsMismatches(this.modelInternal!, norm.model as Record<string, unknown>);
      // этап 255: щитки после нормализации не теряются; редактор дополняет щиток-предмет
      // без записи записью по умолчанию (SHIELDS.restore) — авто-запись не потеря
      const shieldsNorm = shieldMismatches(
        structuredClone((this.modelInternal!["shields"] ?? {}) as Record<string, never>),
        ((norm.model as Record<string, unknown>)["shields"] ?? {}) as Record<string, never>,
        { allowAutoCreate: true },
      );
      // этап 128 (ревью 127 R1/R2/R4): комнаты до записи сверяются с базой (сервер /
      // последний успешный save) с политикой локальных изменений стен: исчезновение
      // затронутой комнаты и новая комната из изменённых стен — предупреждение,
      // потеря незатронутой комнаты — атомарный отказ операции.
      // T24: комнаты редактор пересчитывает при штатном сохранении (план "c" → draw).
      // Этап 137: normalize повторяет этот пересчёт, поэтому в копии уже перестроенные
      // комнаты. Страховка: если rooms2 в копии пусто, а редактор отчитался списком
      // комнат (norm.rooms), контурную сверку откладываем до верификации после записи.
      const normRoomsMap = ((norm.model as Record<string, unknown>)["rooms2"] ?? (norm.model as Record<string, unknown>)["rooms1"]) as Record<string, unknown> | undefined;
      const roomsPendingInCopy = (normRoomsMap === undefined || Object.keys(normRoomsMap).length === 0) && (norm.rooms?.length ?? 0) > 0;
      const wallPolicy = this.roomChangePolicy(clone.walls as unknown as Record<string, unknown>);
      const roomsNormCheck = roomsPendingInCopy
        ? { problems: [], warnings: [] }
        : roomsSaveCompare(
            (this.roomSaveBase?.rooms ?? ((this.modelInternal!["rooms2"] ?? this.modelInternal!["rooms1"]) as Record<string, unknown> | undefined)) as Record<string, unknown> | undefined,
            normRoomsMap,
            "normalize",
            wallPolicy,
            // этап 318, ревью 319 №1: комнаты с изменённым набором zone_c-делителей —
            // от базы сверки (сервер / последний save), а не от рабочей копии:
            // добавленные И удалённые делители, деление/слияние зон редактором
            // штатно сбрасывает имена/состав зон
            {
              zoneDivisionRooms: roomsWithChangedZoneCDividers(
                (this.roomSaveBase
                  ? ({ rooms2: this.roomSaveBase.rooms, zone_delimiters: this.roomSaveBase.zoneDelimiters } as unknown as Record<string, unknown>)
                  : (this.modelInternal! as unknown as Record<string, unknown>)),
                norm.model as unknown as Record<string, unknown>,
              ),
              // этап 347: комнаты с правками полей через room_set_name/room_set_color
              // сверяются с рабочей копией — база поля ещё не содержит
              userEditedRooms: this.roomFieldEdited,
              workingRooms: (this.modelInternal!["rooms2"] ?? this.modelInternal!["rooms1"]) as Record<string, unknown> | undefined,
            },
          );
      warnings.push(...roomsNormCheck.warnings);
      if (roomsNormCheck.problems.length > 0) {
        throw new McpError("INVALID_GEOMETRY", `после нормализации редактор потерял или изменил комнаты, не затронутые изменёнными стенами — мутация отменена`, {
          details: { room_mismatches: roomsNormCheck.problems },
        });
      }
      // этап 260: разделители зон потолка после нормализации не теряются
      // (сопоставление комнат по контуру; ревью 261 №5: комната, затронутая
      // изменёнными стенами и исчезнувшая, — штатный случай, предупреждение;
      // живой эталон 262: id комнат редактор пересоздаёт при перестройке —
      // затронутость считается по геометрии комнат ожидания; ревью 263 N1:
      // затронутость строже affectedRoomIds — сосед через общую стену при
      // Т-примыкании не затронут)
      const zoneAffected = zoneAffectedRoomIds(this.modelInternal as unknown as Record<string, unknown>, wallPolicy);
      const zoneNorm = zoneDelimiterCompare(
        this.modelInternal! as unknown as Record<string, unknown>,
        norm.model as unknown as Record<string, unknown>,
        "normalize",
        { affectedRooms: zoneAffected },
      );
      // этап 273: тёплые стены после нормализации не теряются (затронутость
      // комнат — по грани стены; части редактор мигрирует — сверка по геометрии)
      const warmNorm = warmWallsCompare(
        this.modelInternal! as unknown as Record<string, unknown>,
        norm.model as unknown as Record<string, unknown>,
        "normalize",
        { affectedRooms: zoneAffected },
      );
      // этап 303: потолочные закладные после нормализации не теряются
      // (затронутость комнат — по грани стены, zoneAffected; связи сверяются
      // по геометрии граней — ревью 304 M6)
      const ceilingRigelNorm = ceilingRigelCompare(
        (this.modelInternal!["rooms2"] ?? this.modelInternal!["rooms1"]) as Record<string, unknown> | undefined,
        ((norm.model as Record<string, unknown>)["rooms2"] ?? (norm.model as Record<string, unknown>)["rooms1"]) as Record<string, unknown> | undefined,
        "normalize",
        {
          affectedRooms: zoneAffected,
          walls: { ...(this.modelInternal!.walls ?? {}), ...((norm.model as Record<string, unknown>)["walls"] ?? {}) } as Record<string, unknown>,
          pillars: { ...(this.modelInternal!.pillars ?? {}), ...((norm.model as Record<string, unknown>)["pillars"] ?? {}) } as Record<string, unknown>,
        },
      );
      warnings.push(...zoneNorm.warnings);
      // ревью 319 №8: нормализация не воскрешает zone_c-делители, удалённые через MCP;
      // ревью 321 N2: в затронутых стенами комнатах — предупреждение (сверка по
      // roomSaveBase — был ли делитель в базе), вне затронутых — отказ
      const zoneResurrected = resurrectedZoneCDividers(
        this.modelInternal as unknown as Record<string, unknown>,
        norm.model as unknown as Record<string, unknown>,
        {
          baseModel: this.roomSaveBase
            ? ({ rooms2: this.roomSaveBase.rooms, zone_delimiters: this.roomSaveBase.zoneDelimiters } as unknown as Record<string, unknown>)
            : undefined,
          affectedRooms: zoneAffected,
        },
      );
      warnings.push(...zoneResurrected.warnings);
      warnings.push(...warmNorm.warnings);
      warnings.push(...ceilingRigelNorm.warnings);
      // этап 391 (major 1 ревью 390): молдинги/ниши развёрток при операциях со
      // стенами. Редактор при перестройке комнат удаляет фигуры исчезнувшей
      // комнаты (Room.delete), переносит фигуры по геометрии рёбер
      // (restorePrsChangeEdges; не поместившуюся фигуру не переносит), при
      // edge_index вне диапазона — на последнюю линию (сигнал 43). MCP сверяет
      // фигуры «до → после» по id: потеря/перенос — видимое предупреждение,
      // висячий prs.room (комнаты нет после операции) — каскад как в Room.delete.
      const prsAffected = prsFiguresAffectedByWalls(this.modelInternal!, norm.model as Model);
      for (const d of prsAffected.dangling) {
        const coll = ((norm.model as Record<string, unknown>)[d.kind === "wall_molding" ? "wall_moldings" : "wall_niches"] ?? {}) as Record<string, unknown>;
        delete coll[d.id];
        warnings.push(`${d.kind === "wall_molding" ? "молдинг развёртки" : "ниша развёртки"} ${d.id} удалён(а): комната ${d.room} больше не существует после операции (висячая ссылка prs.room — каскад как Room.delete бандла)`);
      }
      warnings.push(...prsAffected.warnings);
      // minor 14 ревью 390: сброс настроек развёрток (prs_first/prs_disabled)
      // при смене нарезки рёбер редактором — без предупреждения терялся молча
      warnings.push(...prsSettingsResetWarnings(this.modelInternal!, norm.model as Model));
      // ревью 335 M1: первый отказ, в который упирается агент (wall_delete при комнате
      // с отделкой, которая исчезает или сливается), называет конкретную причину и
      // порядок снятия отделки — из фактических расхождений, а не общим списком категорий
      if (finishNorm.problems.length > 0) {
        const finishHint = finishLossHint(finishNorm.losses);
        throw new McpError("INVALID_GEOMETRY", `после нормализации редактор потерял или изменил отделку комнаты — мутация отменена; ${finishHint}`, {
          details: { finish_mismatches: finishNorm.problems, hint: finishHint },
        });
      }
      if (lostCablesNorm.length > 0 || cablesGraphNorm.length > 0 || cablesConnNorm.length > 0 || subsNorm.length > 0 || demolitionNorm.length > 0 || dimsNorm.length > 0 || climateNorm.length > 0 || shieldsNorm.length > 0 || zoneNorm.problems.length > 0 || zoneResurrected.problems.length > 0 || warmNorm.problems.length > 0 || ceilingRigelNorm.problems.length > 0) {
        throw new McpError("INVALID_GEOMETRY", `после нормализации редактор потерял или изменил связи «выключатель → светильник», под-розетки, отделку, пометки демонтажа, размеры/комментарии, сущности климата, щитки, разделители зон потолка или тёплые стены — мутация отменена`, {
          details: { lost_cables: lostCablesNorm, cables_mismatches: cablesGraphNorm, cables_connection_mismatches: cablesConnNorm, socket_group_mismatches: subsNorm, finish_mismatches: finishNorm.problems, demolition_mismatches: demolitionNorm, dims_mismatches: dimsNorm, climate_mismatches: climateNorm, shield_mismatches: shieldsNorm, zone_mismatches: [...zoneNorm.problems, ...zoneResurrected.problems], warmwall_mismatches: warmNorm.problems, ceiling_rigel_mismatches: ceilingRigelNorm.problems },
        });
      }
      // нормализованная копия становится канонической
      const prevModelRooms = (this.modelInternal!["rooms2"] ?? this.modelInternal!["rooms1"]) as Record<string, unknown> | undefined;
      this.modelInternal = toModel(structuredClone(norm.model as unknown as Record<string, unknown>));
      // M2 ревью 348: id комнат сменился редактором — отметки правок полей
      // переносятся на наследников до следующей сверки
      this.remapRoomFieldEdited(
        prevModelRooms,
        (this.modelInternal["rooms2"] ?? this.modelInternal["rooms1"]) as Record<string, unknown> | undefined,
      );
      if ((norm.rooms ?? []).length > 0) this.roomsCache = norm.rooms!;
    }
    this.project.dirty = true;
    this.pushSnapshot(label);
    return { result, warnings };
  }

  /**
   * Мутация рабочей копии: fn меняет модель, после — снимок истории и dirty.
   * На сервер не сохраняет: сохранение — только project_save.
   * Этап 55, ревью №6: атомарность общим механизмом — fn получает клон модели и при
   * исключении каноническая копия не меняется (замена только при успехе). Инструменты,
   * которые сами проверяют аргументы до записи, от этого не зависят, но частично
   * изменившую модель при ошибке внутри fn apply откатывает всегда.
   */
  apply<T>(label: string, fn: (model: Model) => T): T {
    const clone = structuredClone(this.modelInternal!);
    const result = fn(clone);
    this.modelInternal = clone;
    this.project!.dirty = true;
    this.pushSnapshot(label);
    return result;
  }

  historyInfo(): { steps: number; canUndo: number; canRedo: number; max: number } {
    return {
      steps: this.snapshots.length - 1,
      canUndo: this.historyIndex,
      canRedo: this.snapshots.length - 1 - this.historyIndex,
      max: MAX_HISTORY,
    };
  }

  undo(steps = 1): { applied: number } {
    let applied = 0;
    while (applied < steps && this.historyIndex > 0) {
      this.historyIndex--;
      applied++;
    }
    if (applied > 0) {
      this.modelInternal = toModel(JSON.parse(this.snapshots[this.historyIndex]!.json) as Record<string, unknown>);
      this.project!.dirty = true;
    }
    return { applied };
  }

  redo(steps = 1): { applied: number } {
    let applied = 0;
    while (applied < steps && this.historyIndex < this.snapshots.length - 1) {
      this.historyIndex++;
      applied++;
    }
    if (applied > 0) {
      this.modelInternal = toModel(JSON.parse(this.snapshots[this.historyIndex]!.json) as Record<string, unknown>);
      this.project!.dirty = true;
    }
    return { applied };
  }

  private backupPath(): string {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    // B3 (аудит 65): objectId/planId в имя файла — только безопасный basename
    // (всё, кроме [0-9A-Za-z_-], заменяется на "_"), traversal исключён.
    const safe = (v: string) => v.replace(/[^0-9A-Za-z_-]/g, "_").slice(0, 40) || "0";
    return join(BACKUPS_DIR, `${safe(this.project!.objectId)}-${safe(this.project!.planId)}-${stamp}.json`);
  }

  /** Снимок модели в backups/ перед каждым сохранением. */
  writeBackup(): string {
    const path = this.backupPath();
    // B3 (аудит 65, ревью 164 m3; ревью 166 n1): BACKUPS_DIR не должен быть
    // symlink наружу. lstat-проверка ДО ensurePrivateDir: chmodSync следует
    // по symlink, и при прежнем порядке цель ссылки успевала получить chmod 700
    // до отказа. Несуществующий каталог — не symlink, создаётся обычным путём.
    const rootStat = lstatSync(BACKUPS_DIR, { throwIfNoEntry: false });
    if (rootStat?.isSymbolicLink()) {
      throw new McpError("INTERNAL", "каталог резервных копий — символическая ссылка — запись отменена");
    }
    ensurePrivateDir(BACKUPS_DIR);
    writePrivateFile(
      path,
      JSON.stringify({ object_id: this.project!.objectId, plan_id: this.project!.planId, save_id: this.project!.saveId, saved_at: new Date().toISOString(), model: this.modelInternal }, null, 1),
    );
    return path;
  }

  /** Хост для save-оркестрации (src/save/orchestration.ts): доступ к состоянию
   *  workspace. Существующий seam WorkspaceDeps/EditorLike сохранён; writeBackup
   *  и история undo/redo (dirty/undo-взаимодействие) остаются в Workspace. */
  private saveHost(): SaveHost {
    return {
      deps: this.deps,
      project: this.project,
      openedEmpty: () => this.openedEmpty,
      model: () => this.modelInternal!,
      setRoomsCache: (rooms) => { this.roomsCache = rooms; },
      roomSaveBase: () => this.roomSaveBase,
      roomChangePolicy: (nowWalls) => this.roomChangePolicy(nowWalls),
      roomFieldEditedRooms: () => this.roomFieldEdited,
      hasEditor: () => this.editorInternal !== null,
      ensureEditor: () => this.ensureEditor(),
      writeBackup: () => this.writeBackup(),
      onVerified: (model) => {
        this.modelInternal = model;
        // база сверки комнат — серверная истина после записи (этап 128);
        // правки полей (этап 347) теперь в базе — отметки снимаются
        this.roomSaveBase = this.captureRoomBase();
        this.roomFieldEdited = new Set();
      },
      onSaved: () => {
        this.snapshots = [];
        this.historyIndex = -1;
        this.pushSnapshot("saved");
      },
    };
  }

  /**
   * Сохранение: сверка save_id с сервером (SAVE_CONFLICT при расхождении, минуя force),
   * снимок в backups/, нормализация редактором, project.save, проверка по GET
   * (надёжнее save_id — отчёт 05, факт 6) с одним повтором при расхождении.
   * Принудительная запись поверх чужих правок — только при явном force: true.
   * Оркестрация — src/save/orchestration.ts (аудит 65 C2); порядок вызовов,
   * повторы и обработка конфликтов не изменены (журналы c2-save-journal).
   */
  async save(options: { force?: boolean } = {}): Promise<SaveOutcome> {
    return runSave(this.saveHost(), options);
  }

  /**
   * Ревью 443 №1/№2: подготовка редактора для экспорта — вызывается ТОЛЬКО под
   * withExportLock. Если текущая страница помечена «загрязнённой» (неопределённое
   * завершение прошлого экспорта: таймаут download, сбой после запуска рендера,
   * неудачное восстановление настроек) — редактор штатно закрывается, и
   * prepareEditor открывает его заново: на новой странице late-download старого
   * заказа не имеет подписчиков и не может завершить новый заказ.
   * M1 (448): pngSheet — заданный лист экспорта PNG; подготовка подавляет
   * автоматический переход редактора на лист из cookie (do_change_plan:false в
   * обоих restore inject.js), чтобы отложенный change_group не занял навигацию
   * перед штатным кликом и не вернул прежний лист после него.
   */
  async prepareExportEditor(opts: { pngSheet?: string } = {}): Promise<{ editor: EditorLike; seen: Record<string, number> }> {
    if (this.editorInternal !== null) {
      const page = (this.editorInternal as { page?: unknown }).page;
      if (page && isPageDirty(page as never)) {
        await this.close();
      }
    }
    return this.prepareEditor({ suppressCookiePlan: opts.pngSheet !== undefined });
  }

  /**
   * Ревью 436 №2: подготовка редактора перед операцией, которая должна видеть
   * ТЕКУЩУЮ модель (рендер, экспорт PDF/PNG) — та же подготовка/сверка, что в
   * renderPlan (счётчики, осевые отрезки стен), но без снимка и без записи на
   * сайт. ensureEditor только открывает/возвращает страницу: после локальных
   * правок (apply без save) страница отстаёт от рабочей модели — без этой
   * сверки экспорт выгружает устаревшую рабочую копию.
   */
  async prepareEditor(opts: { suppressCookiePlan?: boolean } = {}): Promise<{ editor: EditorLike; seen: Record<string, number> }> {
    const editor = await this.ensureEditor();
    const expected = modelCounts(this.modelInternal!);
    const prepared = structuredClone(this.modelInternal!);
    prepareForRestore(prepared);
    const norm = await editor.normalize(prepared as unknown as Record<string, unknown>, undefined, opts);
    if ((norm.rooms ?? []).length > 0) this.roomsCache = norm.rooms!;
    // Счётчики «что видит редактор»: walls/openings/items/pillars/rigels — из
    // отчёта адаптера (after), остальные коллекции — из нормализованной модели,
    // ключи — публичные ключи реестра MODEL_ENTITY_COLLECTIONS
    // (PUBLIC_COLLECTION_KEYS, газовые линии — gas_lines), чтобы новая сущность
    // не выпадала из сверки рендера (раньше вручную отставали cables/rulers/comments
    // и трубы климата). Публичные ключи — те же, что в will_delete и counts.
    const normModel = norm.model as Record<string, unknown>;
    const normModelCount = (key: string): number =>
      Object.keys((normModel[key] as Record<string, unknown> | null | undefined) ?? {}).length;
    const seen: Record<string, number> = {
      walls: norm.after.walls,
      openings: norm.after.holes,
      items: norm.after.items,
      pillars: norm.after.pillars ?? normModelCount("pillars"),
      rigels: norm.after.rigels ?? normModelCount("rigels"),
    };
    for (const key of MODEL_ENTITY_COLLECTIONS) {
      if (key === "walls" || key === "items" || key === "pillars" || key === "rigels") continue;
      seen[PUBLIC_COLLECTION_KEYS[key]] = normModelCount(key);
    }
    // стены — по каноническому набору осевых отрезков (ревью v0.1.1-r2 R2-3):
    // слияние/разрез коллинеарных стен — допустимая нормализация, сдвиг и лишние
    // стены — расхождение; проёмы и предметы — по счётчикам
    const localSegments = wallAxisSegments(this.modelInternal!.walls);
    const editorSegments = wallAxisSegments((norm.model as { walls?: Record<string, unknown> }).walls as Record<string, { p1: { x: number; y: number }; p2: { x: number; y: number } }>);
    const mismatch: string[] = [];
    if (!wallAxisSetsEqual(editorSegments, localSegments)) {
      mismatch.push(`стены: осевые отрезки в модели ${localSegments.length} (покрытие ${Math.round(wallAxisCoverageCm(this.modelInternal!.walls) * 10)} мм), в редакторе ${editorSegments.length} (покрытие ${Math.round(wallAxisCoverageCm((norm.model as { walls?: Record<string, unknown> }).walls as Record<string, { p1: { x: number; y: number }; p2: { x: number; y: number } }>) * 10)} мм)`);
    }
    if (seen.openings !== expected.openings) mismatch.push(`openings: в модели ${expected.openings}, в редакторе ${seen.openings}`);
    for (const key of MODEL_ENTITY_COLLECTIONS) {
      if (key === "walls") continue;
      const pub = PUBLIC_COLLECTION_KEYS[key];
      if (seen[pub] !== expected[pub]) mismatch.push(`${pub}: в модели ${expected[pub]}, в редакторе ${seen[pub]}`);
    }
    if (mismatch.length > 0) {
      throw new McpError("RENDER_OUT_OF_SYNC", `редактор показывает не текущую модель (${mismatch.join(", ")}) — операция не выполняется`, {
        hint: "повторите операцию; при повторении сверьтесь с model_get и model_validate",
        details: { workspace: expected, editor: seen },
      });
    }
    return { editor, seen };
  }

  /**
   * Рендер плана (дефект 1, отчёт 11): перед скриншотом в редактор синхронизируется
   * ВСЯ каноническая модель workspace (стены, проёмы, предметы) — тот же
   * restore→draw→copy, что перед сохранением. Если счётчики объектов, которые
   * видит редактор, расходятся с моделью — RENDER_OUT_OF_SYNC, картинка не отдаётся.
   * В ответе — ревизия: хэш модели и счётчики объектов.
   */
  async renderPlan(options: RenderOptions & { dir?: string } = {}): Promise<RenderedPlan> {
    const { editor, seen } = await this.prepareEditor();
    const expected = modelCounts(this.modelInternal!);
    const res = await renderPlanToFile(editor, {
      ...options,
      itemIds: itemIdsForSheet(this.modelInternal!, options.sheet ?? "init"),
    });
    const revision: RenderRevision = {
      model_hash: modelHash(this.modelInternal!),
      save_id: this.project?.saveId ?? null,
      walls: expected.walls,
      openings: expected.openings,
      items: expected.items,
      pillars: expected.pillars,
      rigels: expected.rigels,
      editor: seen as RenderRevision["editor"],
    };
    return { ...res, revision };
  }
  /**
   * Раскладка развёрток комнаты (этап 406, room_prs_layout): oid линий
   * развёрток назначает настоящий код редактора (ROOMS2[id].createEdgesPrs()
   * через адаптер — тот же путь Chromium, что нормализация save: editor-guard,
   * assertModelSafeForEditor). Атомарно: ответ страницы проверяется
   * (applyPrsLayout) внутри apply — при любой ошибке рабочая модель не
   * меняется; на сайт ничего не пишется до project_save. Раскладка уже есть —
   * no-op (oid прежние, редактор их сохраняет до пересчёта линий).
   */
  async prsLayout(roomRef: string): Promise<PrsLayoutResult> {
    if (!this.project) throw new McpError("INVALID_ARGUMENT", "проект не открыт — сначала project_open");
    const base = this.modelInternal!;
    const { id, room, label } = prsLayoutTarget(base, roomRef);
    if (hasRealPrsLayout(room)) {
      return {
        room: label, site_id: id, created: false, lines: prsLayoutLines(base, id),
        message: "раскладка развёрток уже есть — модель не изменена",
      };
    }
    if (this.offline) {
      throw new McpError("INVALID_ARGUMENT", "раскладку развёрток строит редактор — в офлайн-режиме она недоступна");
    }
    const editor = await this.ensureEditor();
    if (typeof editor.prsLayout !== "function") {
      throw new McpError("EDITOR_INCOMPATIBLE", "адаптер редактора не поддерживает раскладку развёрток");
    }
    const prepared = structuredClone(base);
    prepareForRestore(prepared);
    const raw = await editor.prsLayout(prepared as unknown as Record<string, unknown>, id);
    // атомарность: за время работы страницы рабочая модель не должна смениться
    if (this.modelInternal !== base) {
      throw new McpError("INTERNAL", "рабочая модель изменилась во время раскладки развёрток — повторите");
    }
    return this.apply("room_prs_layout", (m) => {
      applyPrsLayout(m, id, raw);
      return {
        room: label, site_id: id, created: true, lines: prsLayoutLines(m, id),
        message: "раскладка развёрток создана редактором; теперь доступен prs_set; на сайт — project_save",
      };
    });
  }

  /**
   * Сверка копии страницы с рабочей моделью (этап 488; ревью 487 №5): оси стен,
   * комнаты; каждая коллекция реестра ВНЕ допустимых для мастера — по набору id
   * (потеря/появление чужой сущности — отказ: пропажа соседнего щитка, предмета,
   * проёма и т.д. раньше проходила проверку). deep — коллекции, сверяемые по
   * содержимому записей, а не только по id (щитки для воды).
   */
  private assertWizardCopy(
    base: Model,
    wizardCopy: Record<string, unknown>,
    allowed: ReadonlySet<string>,
    deep: ReadonlySet<string>,
    what: string,
  ): void {
    const baseWalls = wallAxisSegments(base.walls);
    const nextWalls = wallAxisSegments((wizardCopy["walls"] ?? {}) as never);
    const mismatch: string[] = [];
    if (!wallAxisSetsEqual(nextWalls, baseWalls)) {
      mismatch.push(`стены: осевые отрезки ${baseWalls.length} → ${nextWalls.length}`);
    }
    const idSet = (v: unknown): Set<string> => new Set(Object.keys((v ?? {}) as object));
    for (const coll of MODEL_ENTITY_COLLECTIONS) {
      if (allowed.has(coll)) continue;
      const a = idSet((base as unknown as Record<string, unknown>)[coll]);
      const b = idSet(wizardCopy[coll]);
      for (const id of a) if (!b.has(id)) mismatch.push(`${coll}: потерян ${id}`);
      for (const id of b) if (!a.has(id)) mismatch.push(`${coll}: новый ${id}`);
      if (deep.has(coll)) {
        const ra = ((base as unknown as Record<string, unknown>)[coll] ?? {}) as Record<string, unknown>;
        const rb = (wizardCopy[coll] ?? {}) as Record<string, unknown>;
        for (const id of a) {
          if (!b.has(id)) continue;
          if (JSON.stringify(ra[id]) !== JSON.stringify(rb[id])) mismatch.push(`${coll}: изменён ${id}`);
        }
      }
    }
    const baseRooms = ((base as unknown as Record<string, unknown>)["rooms2"] ?? (base as unknown as Record<string, unknown>)["rooms1"]) as Record<string, unknown> | undefined;
    const nextRooms = (wizardCopy["rooms2"] ?? wizardCopy["rooms1"]) as Record<string, unknown> | undefined;
    if (Object.keys(baseRooms ?? {}).length !== Object.keys(nextRooms ?? {}).length) {
      mismatch.push(`комнаты: ${Object.keys(baseRooms ?? {}).length} → ${Object.keys(nextRooms ?? {}).length}`);
    }
    if (mismatch.length > 0) {
      throw new McpError("INTERNAL", `${what}: модель страницы расходится с рабочей копией (${mismatch.join("; ")}) — результат мастера не принят`, {
        hint: "повторите операцию; при повторении сверьте модель (model_get) и не сохраняйте проект",
      });
    }
  }

  /** Незакрытый preview двухфазного мастера (этап 488): сверка токена и модели. */
  private wizardApplyPending(kind: "water" | "shield", token: string | undefined): NonNullable<Workspace["wizardPreview"]> {
    if (!this.project) throw new McpError("INVALID_ARGUMENT", "проект не открыт — сначала project_open");
    if (!token) {
      throw new McpError("INVALID_ARGUMENT", "нужен preview_token: сначала выполните мастера с mode:'preview' (по умолчанию), затем mode:'apply' с его токеном");
    }
    const pending = this.wizardPreview;
    if (!pending || pending.kind !== kind || pending.token !== token) {
      throw new McpError("INVALID_ARGUMENT", `preview_token не действителен для ${kind}_auto_build: сначала выполните mode:'preview' и передайте его токен`);
    }
    if (modelHash(this.modelInternal!) !== pending.baseHash) {
      this.wizardPreview = null;
      throw new McpError("STALE_PREVIEW", "модель изменилась с момента preview — токен недействителен; выполните preview заново (результат прошлого preview не применяется)");
    }
    return pending;
  }

  /**
   * Мастер «Построить узлы/трубы водоснабжения» — ДВУХФАЗНЫЙ (этап 488; решение
   * координатора п.1/п.2): mode:'preview' (по умолчанию) исполняет мастера в
   * странице на синхронизированной копии — рабочая модель и сайт НЕ меняются;
   * ответ — полный дифф по всему проекту (добавлено/удалено/перенесено/объединено)
   * и preview_token. mode:'apply' + preview_token применяет ровно этот результат,
   * если модель не изменилась с preview (STALE_PREVIEW); дифф, удаляющий/переносящий/
   * объединяющий СУЩЕСТВУЮЩИЕ элементы, требует confirm_destructive:true;
   * room_ids — только фильтр проверки: затронутое вне выбранных комнат —
   * OUT_OF_SCOPE_CHANGES с перечнем, без частичного применения.
   */
  async waterAutoBuild(args: {
    nodes?: boolean;
    pipes?: boolean;
    room_ids?: string[];
    mode?: "preview" | "apply";
    preview_token?: string;
    confirm_destructive?: boolean;
  }): Promise<WaterAutoBuildResult> {
    if (args.mode === "apply") return this.waterApply(args);
    if (!this.project) throw new McpError("INVALID_ARGUMENT", "проект не открыт — сначала project_open");
    const nodes = args.nodes ?? true;
    const pipes = args.pipes ?? true;
    if (!nodes && !pipes) {
      throw new McpError("INVALID_ARGUMENT", "мастер не выбран: nodes=false и pipes=false — укажите хотя бы одного true");
    }
    const roomIds = args.room_ids ?? [];
    // валидация аргументов — до любых обращений к редактору/офлайн-проверке
    assertRoomsExist(this.modelInternal!, roomIds);
    if (this.offline) {
      throw new McpError("INVALID_ARGUMENT", "мастера автопостроения выполняет редактор — в офлайн-режиме они недоступны");
    }
    const base = this.modelInternal!;
    const editor = await this.ensureEditor();
    if (typeof editor.waterAutoBuild !== "function") {
      throw new McpError("EDITOR_INCOMPATIBLE", "адаптер редактора не поддерживает мастера водоснабжения");
    }
    // синхронизация страницы с рабочей моделью (счётчики и оси стен — как перед экспортом)
    await this.prepareEditor();
    if (this.modelInternal !== base) {
      throw new McpError("INTERNAL", "рабочая модель изменилась во время подготовки редактора — повторите");
    }
    const raw = await editor.waterAutoBuild({ nodes, pipes });
    if (this.modelInternal !== base) {
      throw new McpError("INTERNAL", "рабочая модель изменилась во время работы мастера — повторите");
    }
    // копия страницы не сошлась с живыми словарями за отведённое время — не принимается
    // (ревью 487 №5: выход по таймауту с несовпадением счётчиков раньше возвращал копию)
    if (raw.poll_timeout) {
      throw new McpError("EDITOR_COPY_UNSTABLE", "копия страницы не сошлась с живыми словарями редактора за отведённое время — результат мастера не принимается, повторите", {
        hint: "при повторении сверьте модель (model_get) — рабочая модель не менялась (preview)",
      });
    }
    // сверка копии страницы: вне items/pipes — по id (щитки — по содержимому записей)
    this.assertWizardCopy(base, raw.copy, new Set(["items", "pipes"]), new Set(["shields"]), "мастер водоснабжения");
    const next = toModel(structuredClone(raw.copy));
    const baseHash = modelHash(base);
    const token = wizardPreviewToken("water", baseHash, modelHash(next));
    const diff = waterDiff(base, next);
    const outOfScope = roomIds.length > 0 ? waterOutOfScope(next, diff, roomIds) : null;
    this.wizardPreview = { token, kind: "water", baseHash, roomIds, result: next, shield: null, built: { nodes, pipes }, warnings: [...raw.warnings] };
    return {
      mode: "preview",
      preview_token: token,
      built: { nodes, pipes },
      ...diff,
      out_of_scope: outOfScope,
      warnings: [...raw.warnings],
      message:
        "preview: узлы/трубы воды построены в странице на копии — рабочая модель и сайт НЕ изменены; " +
        "примените mode:'apply' с этим preview_token" +
        (roomIds.length > 0 ? ` (room_ids=[${roomIds.join(", ")}] — только фильтр проверки: затронутое вне выбранных комнат отклонит apply — OUT_OF_SCOPE_CHANGES)` : "") +
        "; на сайт — project_save после apply",
    } satisfies WaterAutoBuildResult;
  }

  /** apply воды (этап 488): строго результат preview, без частичного применения. */
  private waterApply(args: { preview_token?: string; confirm_destructive?: boolean }): WaterAutoBuildResult {
    const pending = this.wizardApplyPending("water", args.preview_token);
    const current = this.modelInternal!;
    const diff = waterDiff(current, pending.result);
    const destructive =
      diff.removed_items.length > 0 || diff.removed_pipes.length > 0 || diff.moved_nodes.length > 0 || diff.merged_nodes.length > 0;
    if (destructive && args.confirm_destructive !== true) {
      throw new McpError(
        "WILL_DELETE",
        `дифф мастера удаляет/переносит/объединяет СУЩЕСТВУЮЩИЕ элементы: предметы ${diff.removed_items.length}, трубы ${diff.removed_pipes.length}, перенесено ${diff.moved_nodes.length}, объединено ${diff.merged_nodes.length} — подтвердите confirm_destructive: true либо выполните preview заново`,
        {
          hint: "см. ответ preview: removed_items/removed_pipes/moved_nodes/merged_nodes",
          details: { removed_items: diff.removed_items.map((e) => e.id), removed_pipes: diff.removed_pipes.map((e) => e.id), moved_nodes: diff.moved_nodes.map((e) => e.id), merged_nodes: diff.merged_nodes },
        },
      );
    }
    if (pending.roomIds.length > 0) {
      const out = waterOutOfScope(pending.result, diff, pending.roomIds);
      if (out.item_ids.length > 0 || out.pipe_ids.length > 0) {
        throw new McpError(
          "OUT_OF_SCOPE_CHANGES",
          `мастер затронул сущности вне выбранных комнат (room_ids): предметы ${out.item_ids.length}, трубы ${out.pipe_ids.length} — применение отказано ЦЕЛИКОМ, частичного применения нет`,
          {
            hint: "выполните preview без room_ids (весь проект) либо в другом скоупе",
            details: out,
          },
        );
      }
    }
    const warnings = [...pending.warnings];
    this.wizardPreview = null;
    return this.apply("water_auto_build", (m) => {
      replaceEntityCollections(m, pending.result);
      return {
        mode: "apply",
        built: pending.built ?? { nodes: true, pipes: true },
        ...diff,
        out_of_scope: null,
        warnings,
        message:
          "узлы/трубы воды применены из preview (результат — черновик: мастер не заменяет проектирование водоснабжения); " +
          "на сайт — project_save",
      } satisfies WaterAutoBuildResult;
    });
  }

  /**
   * Мастер «Построить автоматически» электрощитка — ДВУХФАЗНЫЙ (этап 488; решение
   * координатора п.1/п.3): mode:'preview' (по умолчанию) исполняет $ShieldBuilder.build()
   * в странице — рабочая модель и сайт НЕ меняются; ответ — дифф записи щитка
   * (will_delete — что будет стёрто) и preview_token. mode:'apply' + preview_token
   * применяет ровно эту запись, если модель не изменилась (STALE_PREVIEW); если
   * щиток был не в штатной начальной структуре — confirm_destructive:true.
   * Этап 489: apply по умолчанию ОТКЛЮЧЁН (NOT_LIVE_VERIFIED до любых изменений)
   * — включается только REMPLANNER_ENABLE_SHIELD_APPLY=1 (экспериментально).
   * Цель — уникальная пара (ключ записи щитка + ID предмета); страница проверяет
   * единственность и «изменилась только целевая запись» (иначе откат страницы);
   * хост перепроверяет обе защиты по копии.
   */
  async shieldAutoBuild(args: {
    shield_id: string;
    mode?: "preview" | "apply";
    preview_token?: string;
    confirm_destructive?: boolean;
    voltage?: boolean;
    socket?: boolean;
    counter?: boolean;
    type_build?: "uzo" | "diff";
    phase?: string;
  }): Promise<ShieldAutoBuildResult> {
    // 489 (решение координатора): apply деструктивен и живьём не верифицирован —
    // по умолчанию ОТКЛЮЧЁН, отказ ДО любых изменений; включается только
    // переменной окружения сервера REMPLANNER_ENABLE_SHIELD_APPLY=1.
    if (args.mode === "apply" && !shieldApplyEnabled()) {
      throw new McpError(
        "NOT_LIVE_VERIFIED",
        "применение мастера щитка (mode:'apply') отключено до живой проверки; используйте preview и соберите щиток в редакторе вручную",
        {
          hint: "экспериментальное включение — переменная окружения сервера REMPLANNER_ENABLE_SHIELD_APPLY=1",
        },
      );
    }
    if (args.mode === "apply") return this.shieldApply(args);
    if (!this.project) throw new McpError("INVALID_ARGUMENT", "проект не открыт — сначала project_open");
    // цель — уникальная пара (ключ записи + id предмета) — по рабочей модели, до редактора
    const pair = resolveShieldPair(this.modelInternal!, args.shield_id);
    if (this.offline) {
      throw new McpError("INVALID_ARGUMENT", "мастера автопостроения выполняет редактор — в офлайн-режиме они недоступны");
    }
    const base = this.modelInternal!;
    const editor = await this.ensureEditor();
    if (typeof editor.shieldAutoBuild !== "function") {
      throw new McpError("EDITOR_INCOMPATIBLE", "адаптер редактора не поддерживает мастер щитка");
    }
    // синхронизация страницы с рабочей моделью (запись щитка по умолчанию создаётся
    // редактором при restore, как SHIELDS.restore)
    await this.prepareEditor();
    if (this.modelInternal !== base) {
      throw new McpError("INTERNAL", "рабочая модель изменилась во время подготовки редактора — повторите");
    }
    const d = SHIELD_DIALOG_DEFAULTS;
    const raw = await editor.shieldAutoBuild({
      shield_key: pair.shield_key,
      shield_item_id: pair.item_id,
      model: base as unknown as Record<string, unknown>,
      voltage: args.voltage ?? d.voltage,
      socket: args.socket ?? d.socket,
      counter: args.counter ?? d.counter,
      phase: args.phase ?? d.phase,
      type_build: args.type_build ?? d.type_build,
    });
    if (this.modelInternal !== base) {
      throw new McpError("INTERNAL", "рабочая модель изменилась во время работы мастера — повторите");
    }
    if (raw.poll_timeout) {
      throw new McpError("EDITOR_COPY_UNSTABLE", "копия страницы не стабилизировалась после мастера щитка — результат не принимается, повторите preview");
    }
    // сверка копии страницы: вне shields — по набору id
    this.assertWizardCopy(base, raw.copy, new Set(["shields"]), new Set(), "мастер щитка");
    const copyShields = (raw.copy["shields"] ?? {}) as Record<string, Record<string, unknown>>;
    const key = raw.shield_key && raw.shield_key !== "" ? raw.shield_key : pair.shield_key;
    if (!key || !copyShields[key]) {
      throw new McpError("EDITOR_COPY_UNSTABLE", `в копии страницы нет записи щитка ${key || "<без ключа>"} — результат мастера не принимается, повторите preview`);
    }
    // двойная проверка хоста (страница уже сверила): изменилась ТОЛЬКО целевая запись
    const baseShields = (base.shields ?? {}) as Record<string, Record<string, unknown>>;
    for (const [k, rec] of Object.entries(copyShields)) {
      if (k === key) continue;
      if (JSON.stringify(rec) !== JSON.stringify(baseShields[k] ?? null)) {
        throw new McpError("SHIELD_SIDE_EFFECT", `мастер изменил чужую запись щитка (${k}) — результат не принимается, повторите preview`);
      }
    }
    for (const k of Object.keys(baseShields)) {
      if (k !== key && !copyShields[k]) {
        throw new McpError("SHIELD_SIDE_EFFECT", `мастер потерял чужую запись щитка (${k}) — результат не принимается, повторите preview`);
      }
    }
    const record = structuredClone(copyShields[key]!) as Record<string, unknown>;
    // устаревшая копия: запись после build не изменилась (бандл всегда перезаписывает
    // рейки/ввод новыми id) — копия отстала, применять нельзя (ревью 487 №5)
    if (pair.shield && JSON.stringify(record) === JSON.stringify(pair.shield)) {
      throw new McpError("EDITOR_COPY_UNSTABLE", "запись щитка в копии страницы не изменилась после мастера — копия устарела, результат не принимается, повторите preview");
    }
    const next = toModel(structuredClone(raw.copy));
    const baseHash = modelHash(base);
    const token = wizardPreviewToken("shield", baseHash, modelHash(next));
    this.wizardPreview = { token, kind: "shield", baseHash, roomIds: [], result: next, shield: { key, itemId: pair.item_id, record }, warnings: [] };
    const before = pair.shield ?? null;
    const willDelete = before !== null && !shieldIsEmpty(before) ? shieldContent(before) : null;
    const after = shieldContent(record);
    const idsBefore = shieldModuleIds(before);
    const idsAfter = shieldModuleIds(record);
    let createdModules = 0;
    for (const id of idsAfter) if (!idsBefore.has(id)) createdModules++;
    let removedModules = 0;
    for (const id of idsBefore) if (!idsAfter.has(id)) removedModules++;
    return {
      mode: "preview",
      preview_token: token,
      shield_key: key,
      item_id: pair.item_id,
      will_delete: willDelete,
      destructive: willDelete !== null,
      created_modules_total: createdModules,
      removed_modules_total: removedModules,
      modules_by_type_after: after.modules_by_type,
      inputs: after.inputs,
      wires: after.wires,
      buses: after.buses,
      collectors: after.collectors,
      warnings: [],
      message:
        "preview: модули щитка собраны в странице на копии — рабочая модель и сайт НЕ изменены; примените mode:'apply' с этим preview_token" +
        (willDelete ? ` (щиток будет стёрт: ${shieldContentSummary(willDelete)} — apply требует confirm_destructive: true)` : "") +
        ". ОГРАНИЧЕНИЕ ОТВЕТСТВЕННОСТИ: результат — ЧЕРНОВИК, подбор автоматов/УЗО не заменяет расчёт электропроектировщика (скил remont-normy).",
    } satisfies ShieldAutoBuildResult;
  }

  /** apply щитка (этап 488): строго запись из preview, только целевая запись. */
  private shieldApply(args: { preview_token?: string; confirm_destructive?: boolean }): ShieldAutoBuildResult {
    const pending = this.wizardApplyPending("shield", args.preview_token);
    const ref = pending.shield!;
    const currentRecord = (((this.modelInternal!.shields ?? {}) as Record<string, Record<string, unknown>>)[ref.key]) ?? null;
    const willDelete = currentRecord !== null && !shieldIsEmpty(currentRecord) ? shieldContent(currentRecord) : null;
    if (willDelete && args.confirm_destructive !== true) {
      throw new McpError(
        "WILL_DELETE",
        `щиток ${ref.key} не пуст — apply СТИРАЕТ текущие рейки/модули/ввод/провода: ${shieldContentSummary(willDelete)}`,
        {
          hint: "см. ответ preview (will_delete); подтвердите confirm_destructive: true либо откажитесь",
          details: { shield_key: ref.key, item_id: ref.itemId, will_delete: willDelete },
        },
      );
    }
    this.wizardPreview = null;
    return this.apply("shield_auto_build", (m) => {
      const shields = ((m.shields ??= {}) as Record<string, unknown>);
      shields[ref.key] = structuredClone(ref.record) as never;
      const after = shieldContent(ref.record);
      const idsBefore = shieldModuleIds(currentRecord);
      const idsAfter = shieldModuleIds(ref.record);
      let createdModules = 0;
      for (const id of idsAfter) if (!idsBefore.has(id)) createdModules++;
      let removedModules = 0;
      for (const id of idsBefore) if (!idsAfter.has(id)) removedModules++;
      return {
        mode: "apply",
        shield_key: ref.key,
        item_id: ref.itemId,
        will_delete: willDelete,
        destructive: willDelete !== null,
        created_modules_total: createdModules,
        removed_modules_total: removedModules,
        modules_by_type_after: after.modules_by_type,
        inputs: after.inputs,
        wires: after.wires,
        buses: after.buses,
        collectors: after.collectors,
        warnings: [],
        message:
          "модули щитка применены из preview (результат — ЧЕРНОВИК: подбор автоматов/УЗО мастером не заменяет расчёт " +
          "электропроектировщика — скил remont-normy, граница ответственности); на сайт — project_save",
      } satisfies ShieldAutoBuildResult;
    });
  }

  /** Ленивый запуск редактора (каталог, рендер, сохранение). */
  async ensureEditor(): Promise<EditorLike> {
    // ревью 378 №14/№15 (единая точка, assertModelSafeForEditor): проверка
    // КАЖДЫЙ раз перед запуском/использованием редактора — по ТЕКУЩЕЙ рабочей
    // копии, а не по кешу от момента открытия: закрывает повторный project_open
    // при запущенном редакторе, undo/redo и reload после save. Страница редактора
    // сама загружает серверную модель и исполняет addIconToPage (innerHTML) —
    // с опасными строками Chromium не запускаем вовсе.
    assertModelSafeForEditor(this.model);
    if (!this.editorInternal) {
      const p = this.project!;
      // инцидент 2026-11-15: анонимный проект — редактор без аккаунтных cookies;
      // аккаунтный проект — чужой object_id редактора запрещён
      this.editorInternal = await this.deps.openEditor(this.deps.session, p.objectId, p.planId, { anonymous: p.anon });
      const compat = (this.editorInternal as { compat?: { object_id?: string | null; plan_id?: string | null } }).compat;
      if (p.anon) {
        // редактор анонимного проекта создаёт СВОИ object_id/plan_id (body data-атрибуты):
        // сохранение и верификационный GET должны идти туда, куда реально пишет редактор
        if (compat?.object_id) p.objectId = compat.object_id;
        if (compat?.plan_id) p.planId = compat.plan_id;
      } else {
        // фактические id — из адаптера (страница); при недоступности сверки её ловит
        // предсохранительная проверка в adapter.save
        const compat = await this.editorInternal.compatInfo().catch(() => null);
        const mismatch: string[] = [];
        if (compat?.object_id && compat.object_id !== p.objectId) mismatch.push(`object_id ${compat.object_id} ≠ ${p.objectId}`);
        if (compat?.plan_id && p.planId && compat.plan_id !== p.planId) mismatch.push(`plan_id ${compat.plan_id} ≠ ${p.planId}`);
        if (mismatch.length > 0) {
          const editor = this.editorInternal;
          this.editorInternal = null;
          await editor.close().catch(() => {});
          throw new McpError("EDITOR_PROJECT_MISMATCH", `редактор открыл не запрошенный проект: ${mismatch.join(", ")} — запись в чужой проект запрещена`, {
            details: { requested_object_id: p.objectId, requested_plan_id: p.planId, editor_object_id: compat?.object_id, editor_plan_id: compat?.plan_id },
          });
        }
      }
    }
    return this.editorInternal;
  }

  async close(): Promise<void> {
    if (this.editorInternal) {
      await this.editorInternal.close().catch(() => {});
      this.editorInternal = null;
    }
  }
}
